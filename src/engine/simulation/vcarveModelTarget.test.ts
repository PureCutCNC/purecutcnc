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

/// <reference types="node" />

/**
 * Plain `v_carve` / `v_carve_medial` model verification target (issue #1566).
 *
 * Run with: npx tsx src/engine/simulation/vcarveModelTarget.test.ts
 */

import { readFileSync } from 'node:fs'
import { defaultOperationForTarget } from '../../store/helpers/operationDefaults'
import { normalizeProject, type ProjectFormatInput } from '../../store/helpers/projectFormat'
import { syncProjectSetups } from '../../store/helpers/setups'
import { projectWithFeatures } from '../../test/projectFixtures'
import { correctShape, letteringProject, roundEndedE } from '../../test/vcarveLettering'
import { findOperationTool } from '../../toolPolicy'
import {
  defaultTool, newProject, rectProfile, slotProfile,
  type Operation, type Project, type SketchFeature, type Tool,
} from '../../types/project'
import { getManifoldModule } from '../csg'
import { verifyExportedOperation } from '../gcode/exportParity'
import { BUNDLED_DEFINITIONS } from '../gcode/definitions'
import { computeOperationToolpath } from '../toolpaths/generateOperation'
import { normalizeToolForProject } from '../toolpaths/geometry'
import type { ToolpathMove, ToolpathResult } from '../toolpaths/types'
import { createSimulationGrid } from './grid'
import {
  MODEL_DEVIATION_GOUGE,
  MODEL_DEVIATION_INTENDED_LEFTOVER,
  MODEL_DEVIATION_UNINTENDED_LEFTOVER,
  verifyAgainstModel,
  verifyAgainstModelChunked,
  type ModelVerificationResult,
} from './modelDeviation'
import { modelSetupView, rasterModelTargetHeights } from './modelTarget'
import type { SimulationReplayItem } from './types'
import { applyVCarveModelTargetChunked } from './vcarveModelTarget'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

function verified(result: ModelVerificationResult): Extract<ModelVerificationResult, { status: 'verified' }> {
  assert(result.status === 'verified', `expected verified result, got ${result.status}${result.status === 'unverified' ? ` (${result.reason})` : ''}`)
  return result
}

function replayItem(project: Project, operation: Operation, toolpath?: ToolpathResult): SimulationReplayItem {
  const tp = toolpath ?? computeOperationToolpath(project, operation)?.result
  assert(tp, `expected toolpath for ${operation.id}`)
  const toolRecord = findOperationTool(project, operation)
  assert(toolRecord, `expected tool for ${operation.id}`)
  const tool = normalizeToolForProject(toolRecord, project)
  return {
    operationId: operation.id,
    operationName: operation.name,
    toolRef: tool.id,
    toolType: tool.type,
    toolRadius: tool.radius,
    vBitAngle: tool.vBitAngle,
    toolpath: tp,
  }
}

function exportedReplayItem(project: Project, operation: Operation): SimulationReplayItem {
  const item = replayItem(project, operation)
  const controller = BUNDLED_DEFINITIONS.find((def) => def.id === 'grbl')
  assert(controller, 'expected bundled grbl post processor')
  const toolRecord = findOperationTool(project, operation)!
  const checked = verifyExportedOperation({
    project: {
      ...project,
      operations: [operation],
    },
    operation,
    tool: normalizeToolForProject(toolRecord, project),
    toolpath: item.toolpath,
    definition: controller,
  })
  assert(checked.motion.status === 'verified', `expected exported motion for ${operation.id}, got ${checked.motion.status}`)
  return {
    ...item,
    toolpath: { operationId: item.operationId, moves: checked.motion.moves, warnings: [], bounds: null },
  }
}

function rectFeature(
  id: string,
  operation: SketchFeature['operation'],
  x: number,
  y: number,
  w: number,
  h: number,
  zBottom: number,
  zTop: number,
  regionMaskMode?: SketchFeature['regionMaskMode'],
): SketchFeature {
  return {
    id,
    name: id,
    kind: 'polygon',
    operation,
    ...(regionMaskMode ? { regionMaskMode } : {}),
    folderId: null,
    visible: true,
    locked: false,
    z_top: zTop,
    z_bottom: zBottom,
    sketch: {
      profile: rectProfile(x, y, w, h),
      origin: { x: 0, y: 0 },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
  }
}

function baseBlockProject(name: string, width: number, height: number, thickness: number, tools: Tool[]): Project {
  const base = newProject(name, 'mm')
  base.stock = { ...base.stock, profile: rectProfile(0, 0, width, height), thickness }
  base.tools = tools
  return base
}

async function testRoundEndedEAgainstOracleAndExported(): Promise<void> {
  console.log('Testing roundEndedE target parity against correctShape(), internal, and exported...')
  for (const kind of ['medial', 'offset'] as const) {
    const { project, loops, topZ } = letteringProject({ operation: kind, source: 'dxf', glyph: roundEndedE(), bitAngle: 60 })
    const op = project.operations[0]
    const internal = replayItem(project, op)
    const exported = exportedReplayItem(project, op)
    const slope = Math.tan((60 * Math.PI) / 360)

    const resInt = verified(await verifyAgainstModel({ project, items: [internal], detailCells: 240 }))
    const resExp = verified(await verifyAgainstModel({ project, items: [exported], detailCells: 240 }))

    // Verify the model target itself agrees with the independent outline oracle.
    const oracle = correctShape(resInt.grid, loops, { slope, depth: 18 })
    let maxTargetDiff = 0
    for (let i = 0; i < resInt.target.length; i += 1) {
      const expectedZ = topZ - oracle.allowed[i]
      maxTargetDiff = Math.max(maxTargetDiff, Math.abs(resInt.target[i] - expectedZ))
    }
    assert(maxTargetDiff < 1e-3, `${kind}: target differs from correctShape oracle by ${maxTargetDiff.toFixed(6)} mm`)

    if (kind === 'offset') {
      assert(resInt.summary.gougeCells === 0, `offset internal: expected 0 gouges, got ${resInt.summary.gougeCells}`)
      assert(resExp.summary.gougeCells === 0, `offset exported: expected 0 gouges, got ${resExp.summary.gougeCells}`)
      assert(resInt.summary.intendedLeftoverCells > 0, 'offset internal: expected centreline ridges as intendedLeftover')
      assert(resExp.summary.intendedLeftoverCells > 0, 'offset exported: expected centreline ridges as intendedLeftover')
      // Only the two 90° outer corners rounded by jtRound (< 0.125 mm = half a cell) stay above tolerance.
      assert(resInt.summary.unintendedLeftoverCells <= 2, `offset internal: expected <= 2 corner cells, got ${resInt.summary.unintendedLeftoverCells}`)
      assert(resExp.summary.unintendedLeftoverCells <= 2, `offset exported: expected <= 2 corner cells, got ${resExp.summary.unintendedLeftoverCells}`)
    } else {
      // Check against default tolerance residual matching v_carve_medial's own Voronoi discretization,
      // and zero deviations at 0.25 mm tolerance (vs 11,520 unintended cells before #1566).
      assert(resInt.summary.unintendedLeftoverCells < 3500, `medial internal: expected dramatic drop from 11520, got ${resInt.summary.unintendedLeftoverCells}`)
      const tolResInt = verified(await verifyAgainstModel({ project, items: [internal], detailCells: 240, tolerance: 0.25 }))
      const tolResExp = verified(await verifyAgainstModel({ project, items: [exported], detailCells: 240, tolerance: 0.25 }))
      assert(tolResInt.summary.gougeCells === 0 && tolResInt.summary.unintendedLeftoverCells === 0,
        `medial internal @0.25mm: expected clean, got ${JSON.stringify(tolResInt.summary)}`)
      assert(tolResExp.summary.gougeCells === 0 && tolResExp.summary.unintendedLeftoverCells === 0,
        `medial exported @0.25mm: expected clean, got ${JSON.stringify(tolResExp.summary)}`)
    }
  }
}

async function testMissingStrokeDroppedPassAndGouge(): Promise<void> {
  console.log('Testing missing stroke, dropped inner pass, uncut narrow stroke, and wall gouge...')
  const v90: Tool = { ...defaultTool('mm', 1), id: 'v90', type: 'v_bit', diameter: 16, vBitAngle: 90, maxCutDepth: 12 }
  const base = baseBlockProject('Missing/Gouge', 40, 24, 15, [v90])
  const slot = rectFeature('slot', 'subtract', 6, 6, 28, 12, 5, 15)
  const board = rectFeature('board', 'add', 0, 0, 40, 24, 0, 15)

  // 1. Missing stroke on medial V-carve stays unintendedLeftover.
  const pMed = projectWithFeatures(base, [board, slot])
  const opMed: Operation = {
    ...defaultOperationForTarget(pMed, 'v_carve_medial', 'rough', { source: 'features', featureIds: ['slot'] }, 0),
    id: 'opMed', toolRef: 'v90', maxCarveDepth: 10, arcFittingEnabled: false,
  }
  pMed.operations = [opMed]
  const emptyItem = replayItem(pMed, opMed, { operationId: opMed.id, moves: [], warnings: [], bounds: null })
  const missingMed = verified(await verifyAgainstModel({ project: pMed, items: [emptyItem], detailCells: 120 }))
  assert(missingMed.summary.unintendedLeftoverCells > 500, `missing medial stroke must report unintendedLeftover, got ${missingMed.summary.unintendedLeftoverCells}`)

  // 2. Offset V-carve: complete pass keeps ridges as intendedLeftover; dropping an inner pass reports unintendedLeftover.
  const pOff = projectWithFeatures(base, [board, slot])
  const opOff: Operation = {
    ...defaultOperationForTarget(pOff, 'v_carve', 'rough', { source: 'features', featureIds: ['slot'] }, 0),
    id: 'opOff', toolRef: 'v90', maxCarveDepth: 10, stepover: 0.5, arcFittingEnabled: false,
  }
  pOff.operations = [opOff]
  const fullOff = replayItem(pOff, opOff)
  const zLevels = [...new Set(fullOff.toolpath.moves.filter((m) => m.kind === 'cut').map((m) => Number(m.from.z.toFixed(4))))].sort((a, b) => b - a)
  assert(zLevels.length >= 6, `expected multiple depth levels, got ${zLevels.length}`)
  const droppedZ = zLevels[Math.floor(zLevels.length / 2)]
  // Drop one middle Z contour AND all deeper passes around it (simulating a dropped inner pass leaving > 2*stepover/slope).
  const droppedMoves = fullOff.toolpath.moves.filter((m) => !(m.kind === 'cut' && Math.abs(m.from.z - droppedZ) < 1e-3 && Math.abs(m.to.z - droppedZ) < 1e-3) && !(m.kind === 'cut' && m.from.z < droppedZ))
  const droppedItem = replayItem(pOff, opOff, { ...fullOff.toolpath, moves: droppedMoves })
  const droppedRes = verified(await verifyAgainstModel({ project: pOff, items: [droppedItem], detailCells: 120 }))
  assert(droppedRes.summary.unintendedLeftoverCells > 100, `dropped inner pass must report unintendedLeftover, got ${droppedRes.summary.unintendedLeftoverCells}`)

  // 3. Complete offset V-carve with uncut narrow stroke (stepover wider than half-width => 0 passes): stays unintendedLeftover.
  const narrow = rectFeature('narrow', 'subtract', 10, 10, 20, 0.8, 5, 15)
  const pNarrow = projectWithFeatures(base, [board, narrow])
  const opNarrow: Operation = {
    ...defaultOperationForTarget(pNarrow, 'v_carve', 'rough', { source: 'features', featureIds: ['narrow'] }, 0),
    id: 'opNarrow', toolRef: 'v90', maxCarveDepth: 10, stepover: 0.6, arcFittingEnabled: false,
  }
  pNarrow.operations = [opNarrow]
  const narrowItem = replayItem(pNarrow, opNarrow)
  assert(narrowItem.toolpath.moves.length === 0, 'narrow stroke below 2*stepover should generate 0 moves')
  const narrowRes = verified(await verifyAgainstModel({ project: pNarrow, items: [narrowItem], detailCells: 160 }))
  assert(narrowRes.summary.unintendedLeftoverCells > 0 && narrowRes.summary.intendedLeftoverCells === 0,
    `uncut narrow stroke must be unintendedLeftover with no allowance spread, got ${JSON.stringify(narrowRes.summary)}`)

  // 4. Cut deeper than the sloped wall while still above the straight pocket floor (z=5) reports a gouge.
  const gougeMove: ToolpathMove = {
    kind: 'cut',
    from: { x: 8, y: 12, z: 10 }, // distance from left wall (x=6) is 2 => wallZ = 13; cutting to z=10 gouges sloped wall while staying above floor 5
    to: { x: 8, y: 12, z: 10 },
  }
  const fullMed = replayItem(pMed, opMed)
  const gougedItem = replayItem(pMed, opMed, { ...fullMed.toolpath, moves: [...fullMed.toolpath.moves, gougeMove] })
  const gougedRes = verified(await verifyAgainstModel({ project: pMed, items: [gougedItem], detailCells: 120 }))
  assert(gougedRes.summary.gougeCells > 0, 'cut deeper than sloped wall (above straight pocket floor) must report gouge')
  const gougeRegion = gougedRes.regions.find((r) => r.class === 'gouge' && r.operationId === 'opMed')
  assert(gougeRegion && gougeRegion.maxDeviation > 2.5, `expected ~3 mm wall gouge, got ${gougeRegion?.maxDeviation}`)
}

async function testWidthLimitedAndDepthLimited(): Promise<void> {
  console.log('Testing width-limited vs maxCarveDepth-limited features...')
  const v90: Tool = { ...defaultTool('mm', 1), id: 'v90', type: 'v_bit', diameter: 16, vBitAngle: 90, maxCutDepth: 12 }
  const base = baseBlockProject('Depth limits', 40, 24, 15, [v90])
  const board = rectFeature('board', 'add', 0, 0, 40, 24, 0, 15)

  // Narrow stroke (width 4 => max V depth 2 mm) modelled 10 mm deep (z: 5..15): target clamps at z=13, no false leftover.
  const narrow = rectFeature('narrow', 'subtract', 8, 10, 24, 4, 5, 15)
  const pNarrow = projectWithFeatures(base, [board, narrow])
  const opNarrow: Operation = {
    ...defaultOperationForTarget(pNarrow, 'v_carve', 'rough', { source: 'features', featureIds: ['narrow'] }, 0),
    id: 'opN', toolRef: 'v90', maxCarveDepth: 10, stepover: 0.25, arcFittingEnabled: false,
  }
  pNarrow.operations = [opNarrow]
  const resNarrow = verified(await verifyAgainstModel({ project: pNarrow, items: [replayItem(pNarrow, opNarrow)], detailCells: 160 }))
  const midRow = Math.floor((12 - resNarrow.grid.originY) / resNarrow.grid.cellSize)
  const midCol = Math.floor((20 - resNarrow.grid.originX) / resNarrow.grid.cellSize)
  const midTarget = resNarrow.target[midRow * resNarrow.grid.cols + midCol]
  assert(Math.abs(midTarget - 13) < 0.2, `width-limited stroke centre target should clamp near 13, got ${midTarget}`)
  assert(resNarrow.summary.gougeCells === 0, `width-limited stroke should have 0 gouges, got ${resNarrow.summary.gougeCells}`)
  assert(resNarrow.summary.unintendedLeftoverCells <= 4, `width-limited stroke should have no large leftover, got ${resNarrow.summary.unintendedLeftoverCells}`)

  // Wide feature (width 16 => depth 8 mm possible) modelled 8 mm deep (z: 7..15), capped by maxCarveDepth = 3:
  // target MUST remain at full model depth (7) so the unreached 5 mm reads as unintendedLeftover.
  const wide = rectFeature('wide', 'subtract', 8, 4, 24, 16, 7, 15)
  const pWide = projectWithFeatures(base, [board, wide])
  const opWide: Operation = {
    ...defaultOperationForTarget(pWide, 'v_carve', 'rough', { source: 'features', featureIds: ['wide'] }, 0),
    id: 'opW', toolRef: 'v90', maxCarveDepth: 3, stepover: 0.25, arcFittingEnabled: false,
  }
  pWide.operations = [opWide]
  const resWide = verified(await verifyAgainstModel({ project: pWide, items: [replayItem(pWide, opWide)], detailCells: 120 }))
  const wRow = Math.floor((12 - resWide.grid.originY) / resWide.grid.cellSize)
  const wCol = Math.floor((20 - resWide.grid.originX) / resWide.grid.cellSize)
  assert(Math.abs(resWide.target[wRow * resWide.grid.cols + wCol] - 7) < 0.2,
    `depth-limited wide feature target must stay at model floor 7, got ${resWide.target[wRow * resWide.grid.cols + wCol]}`)
  assert(resWide.summary.unintendedLeftoverCells > 50,
    `depth-limited wide feature must report unreached depth as unintendedLeftover, got ${resWide.summary.unintendedLeftoverCells}`)
}

async function testClosedLineAndIsland(): Promise<void> {
  console.log('Testing closed line target and region with island/hole...')
  const v90: Tool = { ...defaultTool('mm', 1), id: 'v90', type: 'v_bit', diameter: 16, vBitAngle: 90, maxCutDepth: 10 }
  const base = baseBlockProject('Line and Island', 40, 28, 15, [v90])
  const board = rectFeature('board', 'add', 0, 0, 40, 28, 0, 15)

  // Closed line target (not subtracted from CSG solid): target lowers down to the V-groove.
  const line = rectFeature('line', 'line', 10, 8, 20, 12, 9, 15)
  const pLine = projectWithFeatures(base, [board, line])
  const opLine: Operation = {
    ...defaultOperationForTarget(pLine, 'v_carve', 'rough', { source: 'features', featureIds: ['line'] }, 0),
    id: 'opL', toolRef: 'v90', maxCarveDepth: 6, stepover: 0.25, arcFittingEnabled: false,
  }
  pLine.operations = [opLine]
  const resLine = verified(await verifyAgainstModel({ project: pLine, items: [replayItem(pLine, opLine)], detailCells: 160 }))
  const lRow = Math.floor((14 - resLine.grid.originY) / resLine.grid.cellSize)
  const lCol = Math.floor((20 - resLine.grid.originX) / resLine.grid.cellSize)
  const lY = resLine.grid.originY + (lRow + 0.5) * resLine.grid.cellSize
  const expectedLineZ = Math.max(9, 15 - Math.min(lY - 8, 20 - lY))
  assert(Math.abs(resLine.target[lRow * resLine.grid.cols + lCol] - expectedLineZ) < 1e-4,
    `closed line centre target should lower to ${expectedLineZ}, got ${resLine.target[lRow * resLine.grid.cols + lCol]}`)
  assert(resLine.summary.gougeCells === 0, `closed line should have 0 gouges, got ${resLine.summary.gougeCells}`)
  assert(resLine.summary.unintendedLeftoverCells <= 4, `closed line should have minimal corner leftover, got ${resLine.summary.unintendedLeftoverCells}`)

  // Subtract feature with an add island inside it: island stays at stock top 15.
  const outer = rectFeature('outer', 'subtract', 6, 4, 28, 20, 9, 15)
  const island = rectFeature('island', 'add', 16, 10, 8, 8, 0, 15)
  const pIsland = projectWithFeatures(base, [board, outer, island])
  const opIsland: Operation = {
    ...defaultOperationForTarget(pIsland, 'v_carve', 'rough', { source: 'features', featureIds: ['outer'] }, 0),
    id: 'opI', toolRef: 'v90', maxCarveDepth: 6, stepover: 0.25, arcFittingEnabled: false,
  }
  pIsland.operations = [opIsland]
  const resIsland = verified(await verifyAgainstModel({ project: pIsland, items: [replayItem(pIsland, opIsland)], detailCells: 160 }))
  const iRow = Math.floor((14 - resIsland.grid.originY) / resIsland.grid.cellSize)
  const iCol = Math.floor((20 - resIsland.grid.originX) / resIsland.grid.cellSize)
  assert(Math.abs(resIsland.target[iRow * resIsland.grid.cols + iCol] - 15) < 1e-4,
    `island top must stay at 15, got ${resIsland.target[iRow * resIsland.grid.cols + iCol]}`)
  // Clipper's jtRound arc approximation around the 90° island corners sags by ~0.012 mm
  // (just past the 0.01 mm default tolerance); assert no real gouge beyond that chord error.
  const worstIslandGouge = Math.max(0, ...resIsland.regions.filter((r) => r.class === 'gouge').map((r) => r.maxDeviation))
  assert(worstIslandGouge < 0.02, `region with island: unexpected gouge ${worstIslandGouge.toFixed(4)} mm`)
}

async function testOverlappingOpsAndDifferentSubtract(): Promise<void> {
  console.log('Testing overlapping V-carve ops, shared pocket target, and overlapping DIFFERENT subtract features...')
  const v90: Tool = { ...defaultTool('mm', 1), id: 'v90', type: 'v_bit', diameter: 16, vBitAngle: 90, maxCutDepth: 12 }
  const flat: Tool = { ...defaultTool('mm', 2), id: 'flat', type: 'flat_endmill', diameter: 2, maxCutDepth: 12 }
  const base = baseBlockProject('Overlaps', 50, 30, 20, [v90, flat])
  const board = rectFeature('board', 'add', 0, 0, 50, 30, 0, 20)

  // 1. Two overlapping plain V-carve ops keep the deeper intended cut (min).
  const shallow = rectFeature('shallow', 'subtract', 6, 8, 24, 14, 17, 20)
  const deep = rectFeature('deep', 'subtract', 16, 8, 24, 14, 13, 20)
  const pTwo = projectWithFeatures(base, [board, shallow, deep])
  const opA: Operation = {
    ...defaultOperationForTarget(pTwo, 'v_carve', 'rough', { source: 'features', featureIds: ['shallow'] }, 0),
    id: 'opA', toolRef: 'v90', maxCarveDepth: 3, stepover: 0.25, arcFittingEnabled: false,
  }
  const opB: Operation = {
    ...defaultOperationForTarget(pTwo, 'v_carve', 'rough', { source: 'features', featureIds: ['deep'] }, 1),
    id: 'opB', toolRef: 'v90', maxCarveDepth: 7, stepover: 0.25, arcFittingEnabled: false,
  }
  pTwo.operations = [opA, opB]
  const resTwo = verified(await verifyAgainstModel({ project: pTwo, items: [replayItem(pTwo, opA), replayItem(pTwo, opB)], detailCells: 125 }))
  const oRow = Math.floor((15 - resTwo.grid.originY) / resTwo.grid.cellSize)
  const oCol = Math.floor((23 - resTwo.grid.originX) / resTwo.grid.cellSize)
  assert(resTwo.target[oRow * resTwo.grid.cols + oCol] < 14,
    `overlapping V-carves must keep deeper surface (<14), got ${resTwo.target[oRow * resTwo.grid.cols + oCol]}`)

  // 2. Pocket sharing the SAME subtract feature with a V-carve: keeps flat pocket floor.
  const shared = rectFeature('shared', 'subtract', 10, 6, 30, 18, 15, 20)
  const pShared = projectWithFeatures(base, [board, shared])
  const opP: Operation = {
    ...defaultOperationForTarget(pShared, 'pocket', 'rough', { source: 'features', featureIds: ['shared'] }, 0),
    id: 'opP', toolRef: 'flat', stepdown: 2.5, stepover: 0.4, stockToLeaveAxial: 0, stockToLeaveRadial: 0, arcFittingEnabled: false,
  }
  const opV: Operation = {
    ...defaultOperationForTarget(pShared, 'v_carve', 'rough', { source: 'features', featureIds: ['shared'] }, 1),
    id: 'opV', toolRef: 'v90', maxCarveDepth: 5, stepover: 0.25, arcFittingEnabled: false,
  }
  pShared.operations = [opP, opV]
  const resShared = verified(await verifyAgainstModel({ project: pShared, items: [replayItem(pShared, opP), replayItem(pShared, opV)], detailCells: 125 }))
  const sRow = Math.floor((8 - resShared.grid.originY) / resShared.grid.cellSize) // 2 mm inside pocket wall
  const sCol = Math.floor((25 - resShared.grid.originX) / resShared.grid.cellSize)
  assert(Math.abs(resShared.target[sRow * resShared.grid.cols + sCol] - 15) < 1e-4,
    `shared pocket floor must stay at 15, got ${resShared.target[sRow * resShared.grid.cols + sCol]}`)
  assert(resShared.summary.gougeCells === 0, `shared pocket+V-carve must have 0 gouges, got ${resShared.summary.gougeCells}`)

  // 3. @zabooma's addition: V-carve overlapping a DIFFERENT subtract feature (pocket floor 17, V-carve z: 14..20).
  const pocket = rectFeature('pocket', 'subtract', 6, 4, 24, 22, 17, 20)
  const vcarveDiff = rectFeature('vcarveDiff', 'subtract', 14, 10, 26, 10, 14, 20)
  const pDiff = projectWithFeatures(base, [board, pocket, vcarveDiff])
  const opPocketDiff: Operation = {
    ...defaultOperationForTarget(pDiff, 'pocket', 'rough', { source: 'features', featureIds: ['pocket'] }, 0),
    id: 'opPocketDiff', toolRef: 'flat', stepdown: 1.5, stepover: 0.4, stockToLeaveAxial: 0, stockToLeaveRadial: 0, arcFittingEnabled: false,
  }
  const opVCarveDiff: Operation = {
    ...defaultOperationForTarget(pDiff, 'v_carve', 'rough', { source: 'features', featureIds: ['vcarveDiff'] }, 1),
    id: 'opVCarveDiff', toolRef: 'v90', maxCarveDepth: 6, stepover: 0.25, arcFittingEnabled: false,
  }
  pDiff.operations = [opPocketDiff, opVCarveDiff]
  const resDiff = verified(await verifyAgainstModel({
    project: pDiff,
    items: [replayItem(pDiff, opPocketDiff), replayItem(pDiff, opVCarveDiff)],
    detailCells: 150,
  }))
  const { cols, rows, originX, originY, cellSize } = resDiff.grid
  let checkedInsidePocket = 0
  let checkedOutsidePocket = 0
  for (let row = 0; row < rows; row += 1) {
    const y = originY + (row + 0.5) * cellSize
    if (y < 10.5 || y > 19.5) continue
    for (let col = 0; col < cols; col += 1) {
      const x = originX + (col + 0.5) * cellSize
      const z = resDiff.target[row * cols + col]
      if (x >= 14.5 && x <= 29.5) {
        // Inside BOTH pocket (floor 17) and V-carve (top 20, bottom 14): target MUST NOT rise above pocket floor 17.
        assert(z <= 17 + 1e-4, `target at (${x.toFixed(2)}, ${y.toFixed(2)}) rose above pocket floor 17 to ${z}`)
        checkedInsidePocket += 1
      } else if (x >= 31 && x <= 39 && y >= 10.5 && y <= 11.5) {
        // Outside pocket, near V-carve wall: target MUST still slope above 17.
        assert(z > 17.5, `outside pocket wall target should slope above 17.5, got ${z} at (${x.toFixed(2)}, ${y.toFixed(2)})`)
        checkedOutsidePocket += 1
      }
    }
  }
  assert(checkedInsidePocket > 50 && checkedOutsidePocket > 10, 'expected cells inside and outside pocket overlap')
  assert(resDiff.summary.gougeCells === 0, `pocket + overlapping V-carve must have 0 gouges, got ${resDiff.summary.gougeCells}`)
}

async function testPureCutExampleOp0018AndOp0019(): Promise<void> {
  console.log('Testing public/examples/purecutcnc.camj op0016-op0019 (including op0018 without f0005 boss)...')
  const raw = JSON.parse(readFileSync(new URL('../../../public/examples/purecutcnc.camj', import.meta.url), 'utf8')) as ProjectFormatInput
  const project = syncProjectSetups(normalizeProject(raw))
  const setup = project.setups?.find((s) => s.id === 'setup-top')
  assert(setup, 'expected setup-top in purecutcnc.camj')
  const ops = project.operations.filter((o) => ['op0016', 'op0017', 'op0018', 'op0019'].includes(o.id))
  const items = ops.map((op) => replayItem(project, op))

  const res = verified(await verifyAgainstModel({ project, setup, items, detailCells: 240 }))
  // On purecutcnc.camj as authored, f0005 ("Rect 5", add z: 0..0.75) stands inside f0002 under f0003 ("PureCut").
  // op0019 ("CNC", z: 0.3..0.6) cuts into f0002's floor (0.6) and reports its ridges as intendedLeftover.
  assert(res.summary.intendedLeftoverCells > 0, 'expected op0019 offset ridges as intendedLeftover')
  const op19Unintended = res.regions.filter((r) => r.class === 'unintendedLeftover' && r.operationId === 'op0019')
  assert(op19Unintended.length === 0, `expected 0 op0019 unintendedLeftover regions, got ${JSON.stringify(op19Unintended)}`)
  // Inside f0005, untouched surface between letters stays at 0.75.
  const f5Row = Math.floor((1.0 - res.grid.originY) / res.grid.cellSize)
  const f5Col = Math.floor((0.92 - res.grid.originX) / res.grid.cellSize)
  assert(Math.abs(res.target[f5Row * res.grid.cols + f5Col] - 0.75) < 1e-4, 'f0005 raised boss must stay at 0.75')

  // Now drop f0005 so op0018 ("PureCut", z: 0.5..0.75) carves directly inside f0002 ("Rect 2", z: 0.6..0.75).
  // Every cell where raw CSG is at/below the pocket floor (i.e. everywhere except the `add` text counters
  // f0003:text:1 / f0003:text:5, which the CSG model itself leaves at 0.75) must stay <= 0.6.
  const withoutF5: Project = {
    ...project,
    features: project.features.filter((f) => f.id !== 'f0005'),
  }
  const itemsNoF5 = withoutF5.operations
    .filter((o) => ['op0016', 'op0017', 'op0018', 'op0019'].includes(o.id))
    .map((op) => replayItem(withoutF5, op))
  const resNoF5 = verified(await verifyAgainstModel({ project: withoutF5, setup, items: itemsNoF5, detailCells: 240 }))
  const moduleNoF5 = await getManifoldModule()
  const rawTargetNoF5 = rasterModelTargetHeights(moduleNoF5, resNoF5.grid, withoutF5, setup)
  assert(rawTargetNoF5, 'expected raw CSG target for purecutcnc without f0005')
  const { cols, rows, originX, originY, cellSize } = resNoF5.grid
  let checkedF3 = 0
  let keptCounters = 0
  for (let row = 0; row < rows; row += 1) {
    const y = originY + (row + 0.5) * cellSize
    if (y < 0.55 || y > 2.45) continue
    for (let col = 0; col < cols; col += 1) {
      const x = originX + (col + 0.5) * cellSize
      if (x < 0.55 || x > 3.45) continue
      const idx = row * cols + col
      const z = resNoF5.target[idx]
      if (rawTargetNoF5[idx] > 0.6 + 1e-4) {
        // Text counter islands remain at their true CSG top (0.75).
        assert(Math.abs(z - rawTargetNoF5[idx]) < 1e-4, `text counter at (${x.toFixed(3)}, ${y.toFixed(3)}) changed from ${rawTargetNoF5[idx]} to ${z}`)
        keptCounters += 1
        continue
      }
      assert(z <= 0.6 + 1e-4, `purecutcnc without f0005: target at (${x.toFixed(3)}, ${y.toFixed(3)}) rose above pocket floor 0.6 to ${z}`)
      if (x >= 1.0 && x <= 2.95 && y >= 1.0 && y <= 1.38) checkedF3 += 1
    }
  }
  assert(checkedF3 > 100 && keptCounters > 0, `expected > 100 carved cells and text counters, got checkedF3=${checkedF3}, keptCounters=${keptCounters}`)
  // op0018's strokes are all shallower than 0.15 in (minZ ~0.681 from z_top=0.75),
  // so without f0005 the raw CSG floor (0.5) rises up to the pocket floor (0.6) and stops there.
  let rawAtBottom = 0
  let clampedAtPocketFloor = 0
  for (let row = 0; row < rows; row += 1) {
    const y = originY + (row + 0.5) * cellSize
    if (y < 1.0 || y > 1.39) continue
    for (let col = 0; col < cols; col += 1) {
      const x = originX + (col + 0.5) * cellSize
      if (x < 1.0 || x > 2.98) continue
      const idx = row * cols + col
      if (rawTargetNoF5[idx] < 0.51) {
        rawAtBottom += 1
        if (Math.abs(resNoF5.target[idx] - 0.6) < 1e-4) clampedAtPocketFloor += 1
      }
    }
  }
  assert(rawAtBottom > 50 && clampedAtPocketFloor === rawAtBottom,
    `expected all ${rawAtBottom} stroke cells clamped at pocket floor 0.6, got ${clampedAtPocketFloor}`)
}

async function testRegionLimitedVCarve(): Promise<void> {
  console.log('Testing region-limited V-carve (include & exclude, medial & offset)...')
  const v90: Tool = { ...defaultTool('mm', 1), id: 'v90', type: 'v_bit', diameter: 16, vBitAngle: 90, maxCutDepth: 10 }
  const base = baseBlockProject('Region V-carve', 60, 40, 20, [v90])
  const board = rectFeature('board', 'add', 0, 0, 60, 40, 0, 20)
  const box = rectFeature('box', 'subtract', 10, 10, 40, 20, 14, 20)
  const inc = rectFeature('inc', 'region', 10, 10, 20, 20, 14, 20, 'include')
  const exc = rectFeature('exc', 'region', 22, 10, 12, 20, 14, 20, 'exclude')

  for (const kind of ['v_carve_medial', 'v_carve'] as const) {
    // Include region [10..30] with maxCarveDepth=6, slope=1 => toolpath covers [10..36].
    const pInc = projectWithFeatures(base, [board, box, inc])
    const opInc: Operation = {
      ...defaultOperationForTarget(pInc, kind, 'rough', { source: 'features', featureIds: ['box', 'inc'] }, 0),
      id: `inc-${kind}`, toolRef: 'v90', maxCarveDepth: 6, stepover: 0.5, arcFittingEnabled: false,
    }
    pInc.operations = [opInc]
    const resInc = verified(await verifyAgainstModel({ project: pInc, items: [replayItem(pInc, opInc)], detailCells: 180 }))
    const row = Math.floor((20 - resInc.grid.originY) / resInc.grid.cellSize)
    // Inside the permitted include slope near x=33 (3 mm from x=36): target must slope near 17, not stay at 14.
    const slopeCol = Math.floor((33 - resInc.grid.originX) / resInc.grid.cellSize)
    assert(Math.abs(resInc.target[row * resInc.grid.cols + slopeCol] - 17) < 0.4,
      `${kind} include: target at x=33 should slope near 17, got ${resInc.target[row * resInc.grid.cols + slopeCol]}`)
    // Well outside include (x=44): target stays at model floor 14 and reports unintendedLeftover.
    const outCol = Math.floor((44 - resInc.grid.originX) / resInc.grid.cellSize)
    assert(Math.abs(resInc.target[row * resInc.grid.cols + outCol] - 14) < 1e-3,
      `${kind} include: target outside region at x=44 must stay at 14, got ${resInc.target[row * resInc.grid.cols + outCol]}`)
    assert(resInc.cellClasses[row * resInc.grid.cols + outCol] === MODEL_DEVIATION_UNINTENDED_LEFTOVER,
      `${kind} include: uncut cell outside region must be unintendedLeftover`)
    assert(resInc.summary.gougeCells === 0, `${kind} include: expected 0 gouges, got ${resInc.summary.gougeCells}`)

    // Exclude region [22..34]: excluded strip stays at model floor 14 (unintendedLeftover); left & right halves slope cleanly.
    const pExc = projectWithFeatures(base, [board, box, exc])
    const opExc: Operation = {
      ...defaultOperationForTarget(pExc, kind, 'rough', { source: 'features', featureIds: ['box', 'exc'] }, 0),
      id: `exc-${kind}`, toolRef: 'v90', maxCarveDepth: 6, stepover: 0.5, arcFittingEnabled: false,
    }
    pExc.operations = [opExc]
    const resExc = verified(await verifyAgainstModel({ project: pExc, items: [replayItem(pExc, opExc)], detailCells: 180 }))
    const excRow = Math.floor((20 - resExc.grid.originY) / resExc.grid.cellSize)
    const excCol = Math.floor((28 - resExc.grid.originX) / resExc.grid.cellSize)
    assert(Math.abs(resExc.target[excRow * resExc.grid.cols + excCol] - 14) < 1e-3,
      `${kind} exclude: target inside excluded strip must stay at 14`)
    assert(resExc.cellClasses[excRow * resExc.grid.cols + excCol] === MODEL_DEVIATION_UNINTENDED_LEFTOVER,
      `${kind} exclude: uncut cell inside excluded strip must be unintendedLeftover`)
    const leftSlopeCol = Math.floor((12 - resExc.grid.originX) / resExc.grid.cellSize)
    assert(Math.abs(resExc.target[excRow * resExc.grid.cols + leftSlopeCol] - 18) < 0.4,
      `${kind} exclude: left carved half target at x=12 should slope near 18, got ${resExc.target[excRow * resExc.grid.cols + leftSlopeCol]}`)
    assert(resExc.summary.gougeCells === 0, `${kind} exclude: expected 0 gouges, got ${resExc.summary.gougeCells}`)
  }
}

async function testFlatBottomUnchangedAndCancellation(): Promise<void> {
  console.log('Testing flat-bottom V-carve chain is skipped and cancellation returns null...')
  const flat: Tool = { ...defaultTool('mm', 1), id: 'flat', type: 'flat_endmill', diameter: 2, maxCutDepth: 12 }
  const v60: Tool = { ...defaultTool('mm', 2), id: 'v60', type: 'v_bit', diameter: 12, vBitAngle: 60, maxCutDepth: 12 }
  const base = baseBlockProject('Flat bottom skip', 50, 40, 20, [flat, v60])
  const board = rectFeature('board', 'add', 0, 0, 50, 40, 0, 20)
  const pocket = rectFeature('pocket', 'subtract', 10, 10, 30, 20, 18, 20)
  const p = projectWithFeatures(base, [board, pocket])
  const clearance: Operation = {
    ...defaultOperationForTarget(p, 'pocket', 'rough', { source: 'features', featureIds: ['pocket'] }, 0),
    id: 'clearance', toolRef: 'flat', stepdown: 1, stepover: 0.4, stockToLeaveAxial: 0, stockToLeaveRadial: 0,
    arcFittingEnabled: false, flatBottomVCarve: {},
  }
  const finish: Operation = {
    ...defaultOperationForTarget(p, 'v_carve_medial', 'finish', { source: 'features', featureIds: ['pocket'] }, 1),
    id: 'finish', toolRef: 'v60', maxCarveDepth: 2, arcFittingEnabled: false,
    chainLink: { rootId: 'clearance', role: 'required' },
  }
  p.operations = [clearance, finish]

  const view = modelSetupView(p, undefined)
  const grid = createSimulationGrid(view.localProject, { targetLongAxisCells: 100 })
  const module = await getManifoldModule()
  const target = rasterModelTargetHeights(module, grid, p, undefined)!
  const noopBudget = { tick: () => false, yieldNow: async () => true, aborted: () => false }
  const res = await applyVCarveModelTargetChunked(
    module, grid, target, view.localProject, view.face, ['clearance', 'finish'], new Set(['clearance', 'finish']), noopBudget,
  )
  assert(res && !res.plainVCarveOps.has('finish') && res.ridgeAllowanceByOp.size === 0,
    'flat-bottom V-carve finish pass must be skipped')
  // Even if caller did not include 'clearance' in flatBottomPasses, chainLink -> flatBottomVCarve root skips it.
  const resChain = await applyVCarveModelTargetChunked(
    module, grid, target, view.localProject, view.face, ['finish'], new Set(), noopBudget,
  )
  assert(resChain && !resChain.plainVCarveOps.has('finish'), 'linked flat-bottom V-carve finish pass must be skipped via root check')

  // Cancellation during verifyAgainstModelChunked returns null cleanly.
  const { project } = letteringProject({ operation: 'offset', source: 'dxf', glyph: roundEndedE(), bitAngle: 60 })
  const op = project.operations[0]
  const controller = new AbortController()
  let yields = 0
  const cancelled = await verifyAgainstModelChunked(
    { project, items: [replayItem(project, op)], detailCells: 160 },
    {
      signal: controller.signal,
      yieldNow: async () => {
        yields += 1
        if (yields === 3) controller.abort()
      },
    },
  )
  assert(cancelled === null && yields === 3, `expected clean cancellation at yield 3, got cancelled=${cancelled !== null}, yields=${yields}`)
}

async function testArcBulgeOverlapOnlyVCarve(): Promise<void> {
  console.log('Testing slotProfile arc-bulge overlap with only the V-carve op in items (F1)...')
  const v90: Tool = { ...defaultTool('mm', 1), id: 'v90', type: 'v_bit', diameter: 16, vBitAngle: 90, maxCutDepth: 12 }
  const base = baseBlockProject('Arc bulge overlap', 40, 40, 20, [v90])
  const board = rectFeature('board', 'add', 0, 0, 40, 40, 0, 20)
  // Slot pocket from (0,20) to (10,20), width 20 (r=10, right semicircular bulge reaches x=20), floor z=17.
  const slotPocket: SketchFeature = {
    id: 'slotPocket',
    name: 'slotPocket',
    kind: 'polygon',
    operation: 'subtract',
    folderId: null,
    visible: true,
    locked: false,
    z_top: 20,
    z_bottom: 17,
    sketch: {
      profile: slotProfile({ x: 0, y: 20 }, { x: 10, y: 20 }, 20),
      origin: { x: 0, y: 0 },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
  }
  // Plain v_carve rect overlapping the slot pocket strictly across its semicircular arc bulge (x in [12, 20]).
  const vcarveRect = rectFeature('vcarveRect', 'subtract', 12, 15, 18, 10, 14, 20)
  const p = projectWithFeatures(base, [board, slotPocket, vcarveRect])
  const opV: Operation = {
    ...defaultOperationForTarget(p, 'v_carve', 'rough', { source: 'features', featureIds: ['vcarveRect'] }, 0),
    id: 'opV', toolRef: 'v90', maxCarveDepth: 6, stepover: 0.25, arcFittingEnabled: false,
  }
  p.operations = [opV]
  // Only the V-carve op is in items (nonVCarveTargetIds is empty => relies on hasOverlappingModelSurface()).
  const res = verified(await verifyAgainstModel({ project: p, items: [replayItem(p, opV)], detailCells: 160 }))
  const { cols, rows, originX, originY, cellSize } = res.grid
  let checked = 0
  let maxViolation = 0
  let violations = 0
  for (let row = 0; row < rows; row += 1) {
    const y = originY + (row + 0.5) * cellSize
    if (y < 15.2 || y > 24.8) continue
    for (let col = 0; col < cols; col += 1) {
      const x = originX + (col + 0.5) * cellSize
      if (x < 12.2 || x > 29.8) continue
      // Strictly inside the semicircular arc bulge centred at (10, 20) with radius 10.
      if (Math.hypot(x - 10, y - 20) >= 9.5) continue
      const z = res.target[row * cols + col]
      checked += 1
      if (z > 17 + 1e-4) {
        violations += 1
        maxViolation = Math.max(maxViolation, z)
      }
    }
  }
  assert(checked > 50, `expected > 50 cells inside arc bulge overlap, got ${checked}`)
  assert(violations === 0,
    `arc-bulge overlap target rose above pocket floor 17 in ${violations} cells (maxZ=${maxViolation.toFixed(4)})`)

  // Multi-segment profile whose circle segment starts at `current` (14,20) instead of profile.start (0,20).
  // With start=(0,20), |start-center|=6 (reaches y=26); with current=(14,20), |current-center|=8 (reaches y=28).
  const offsetCirclePocket: SketchFeature = {
    id: 'offsetCirclePocket',
    name: 'offsetCirclePocket',
    kind: 'polygon',
    operation: 'subtract',
    folderId: null,
    visible: true,
    locked: false,
    z_top: 20,
    z_bottom: 17,
    sketch: {
      profile: {
        start: { x: 0, y: 20 },
        segments: [
          { type: 'line', to: { x: 14, y: 20 } },
          { type: 'circle', center: { x: 6, y: 20 }, to: { x: 14, y: 20 }, clockwise: false },
        ],
        closed: true,
      },
      origin: { x: 0, y: 0 },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
  }
  const vcarveCircleRect = rectFeature('vcarveCircleRect', 'subtract', 2, 26.5, 10, 9, 14, 20)
  const pCircle = projectWithFeatures(base, [board, offsetCirclePocket, vcarveCircleRect])
  const opVCircle: Operation = {
    ...defaultOperationForTarget(pCircle, 'v_carve', 'rough', { source: 'features', featureIds: ['vcarveCircleRect'] }, 0),
    id: 'opVCircle', toolRef: 'v90', maxCarveDepth: 6, stepover: 0.25, arcFittingEnabled: false,
  }
  pCircle.operations = [opVCircle]
  const resCircle = verified(await verifyAgainstModel({ project: pCircle, items: [replayItem(pCircle, opVCircle)], detailCells: 160 }))
  let circleChecked = 0
  for (let row = 0; row < resCircle.grid.rows; row += 1) {
    const y = resCircle.grid.originY + (row + 0.5) * resCircle.grid.cellSize
    if (y < 26.6 || y > 35.4) continue
    for (let col = 0; col < resCircle.grid.cols; col += 1) {
      const x = resCircle.grid.originX + (col + 0.5) * resCircle.grid.cellSize
      if (x < 2.1 || x > 11.9) continue
      if (Math.hypot(x - 6, y - 20) >= 7.5) continue
      circleChecked += 1
      assert(resCircle.target[row * resCircle.grid.cols + col] <= 17 + 1e-4,
        `offset circle overlap target rose above pocket floor 17 at (${x.toFixed(2)}, ${y.toFixed(2)}): ${resCircle.target[row * resCircle.grid.cols + col]}`)
    }
  }
  assert(circleChecked > 10, `expected > 10 cells inside offset circle overlap, got ${circleChecked}`)
}

async function testUnrelatedPocketSkipsCeilingAndProfileStockMask(): Promise<void> {
  console.log('Testing unrelated pocket skips ceiling rebuild (Copilot #2) and profile stock masking (Copilot #3)...')
  const v90: Tool = { ...defaultTool('mm', 1), id: 'v90', type: 'v_bit', diameter: 16, vBitAngle: 90, maxCutDepth: 12 }
  const flat: Tool = { ...defaultTool('mm', 2), id: 'flat', type: 'flat_endmill', diameter: 2, maxCutDepth: 12 }
  const base = baseBlockProject('Unrelated pocket', 80, 30, 20, [v90, flat])
  const board = rectFeature('board', 'add', 0, 0, 80, 30, 0, 20)
  const vcarveRect = rectFeature('vcarveRect', 'subtract', 6, 8, 18, 14, 14, 20)
  const farPocket = rectFeature('farPocket', 'subtract', 52, 8, 18, 14, 17, 20)
  const p = projectWithFeatures(base, [board, vcarveRect, farPocket])
  const opV: Operation = {
    ...defaultOperationForTarget(p, 'v_carve', 'rough', { source: 'features', featureIds: ['vcarveRect'] }, 0),
    id: 'opV', toolRef: 'v90', maxCarveDepth: 6, stepover: 0.25, arcFittingEnabled: false,
  }
  const opFar: Operation = {
    ...defaultOperationForTarget(p, 'pocket', 'rough', { source: 'features', featureIds: ['farPocket'] }, 1),
    id: 'opFar', toolRef: 'flat', stepdown: 1.5, stepover: 0.4, stockToLeaveAxial: 0, stockToLeaveRadial: 0, arcFittingEnabled: false,
  }
  p.operations = [opV, opFar]

  const view = modelSetupView(p, undefined)
  const grid = createSimulationGrid(view.localProject, { targetLongAxisCells: 120 })
  const module = await getManifoldModule()
  const measureYields = async (opIds: string[]): Promise<number> => {
    const target = rasterModelTargetHeights(module, grid, p, undefined)!
    let yields = 0
    const budget = {
      tick: () => false,
      yieldNow: async () => { yields += 1; return true },
      aborted: () => false,
    }
    const res = await applyVCarveModelTargetChunked(
      module, grid, target, view.localProject, view.face, opIds, new Set(), budget,
    )
    assert(res !== null, 'expected non-null result')
    return yields
  }
  const soloYields = await measureYields(['opV'])
  const unrelatedYields = await measureYields(['opV', 'opFar'])
  assert(unrelatedYields === soloYields,
    `unrelated disjoint pocket must not rebuild CSG ceiling (soloYields=${soloYields}, unrelatedYields=${unrelatedYields})`)

  // Control: when a non-V-carve pocket SHARES the same subtract target, ceiling rebuild MUST still run.
  const opShared: Operation = {
    ...defaultOperationForTarget(p, 'pocket', 'rough', { source: 'features', featureIds: ['vcarveRect'] }, 2),
    id: 'opShared', toolRef: 'flat', stepdown: 1.5, stepover: 0.4, stockToLeaveAxial: 0, stockToLeaveRadial: 0, arcFittingEnabled: false,
  }
  const pShared = { ...p, operations: [opV, opShared] }
  const sharedView = modelSetupView(pShared, undefined)
  let sharedYields = 0
  const sharedTarget = rasterModelTargetHeights(module, grid, pShared, undefined)!
  const sharedRes = await applyVCarveModelTargetChunked(
    module, grid, sharedTarget, sharedView.localProject, sharedView.face, ['opV', 'opShared'], new Set(),
    { tick: () => false, yieldNow: async () => { sharedYields += 1; return true }, aborted: () => false },
  )
  assert(sharedRes !== null && sharedYields > soloYields,
    `shared pocket target must still rebuild CSG ceiling (soloYields=${soloYields}, sharedYields=${sharedYields})`)

  // Non-shaped profile stock (`stock.sourceFeatureId`): outside-profile cells are masked to 0 in grid.topZ
  // without populating grid.initialTopZ. A subtract target extending beyond the stock outline must stay 0 there.
  const outlineFeature = rectFeature('stockOutline', 'add', 0, 0, 30, 30, 0, 10)
  // Cut a corner notch using an L-shaped polygon stock profile so bounding-box cells outside the polygon are masked to 0.
  outlineFeature.sketch.profile = {
    start: { x: 0, y: 0 },
    segments: [
      { type: 'line', to: { x: 30, y: 0 } },
      { type: 'line', to: { x: 30, y: 15 } },
      { type: 'line', to: { x: 15, y: 15 } },
      { type: 'line', to: { x: 15, y: 30 } },
      { type: 'line', to: { x: 0, y: 30 } },
      { type: 'line', to: { x: 0, y: 0 } },
    ],
    closed: true,
  }
  const baseProfile = newProject('Profile stock mask', 'mm')
  baseProfile.tools = [v90]
  baseProfile.stock = {
    ...baseProfile.stock,
    profile: outlineFeature.sketch.profile,
    thickness: 10,
    sourceFeatureId: outlineFeature.id,
  }
  // Subtract target straddles the missing upper-right quadrant (x in [15..30], y in [15..30]).
  const overhangSubtract = rectFeature('overhang', 'subtract', 5, 5, 22, 22, 4, 10)
  const pProf = projectWithFeatures(baseProfile, [outlineFeature, overhangSubtract])
  const opProf: Operation = {
    ...defaultOperationForTarget(pProf, 'v_carve', 'rough', { source: 'features', featureIds: ['overhang'] }, 0),
    id: 'opProf', toolRef: 'v90', maxCarveDepth: 6, stepover: 0.25, arcFittingEnabled: false,
  }
  pProf.operations = [opProf]
  const resProf = verified(await verifyAgainstModel({ project: pProf, items: [replayItem(pProf, opProf)], detailCells: 120 }))
  assert(resProf.grid.initialTopZ === undefined, 'expected non-shaped sourceFeatureId stock to leave initialTopZ undefined')
  const { cols, rows, originX, originY, cellSize } = resProf.grid
  let checkedOutside = 0
  let raisedOutside = 0
  let maxOutside = 0
  for (let row = 0; row < rows; row += 1) {
    const y = originY + (row + 0.5) * cellSize
    if (y < 16 || y > 26.5) continue
    for (let col = 0; col < cols; col += 1) {
      const x = originX + (col + 0.5) * cellSize
      if (x < 16 || x > 26.5) continue
      const idx = row * cols + col
      if (resProf.grid.topZ[idx] !== 0) continue
      checkedOutside += 1
      if (resProf.target[idx] > 1e-4) {
        raisedOutside += 1
        maxOutside = Math.max(maxOutside, resProf.target[idx])
      }
    }
  }
  assert(checkedOutside > 50, `expected > 50 masked outside-profile cells inside overhang subtract, got ${checkedOutside}`)
  assert(raisedOutside === 0,
    `outside-profile masked cells raised above 0 in ${raisedOutside} cells (maxZ=${maxOutside.toFixed(4)})`)
}

async function main(): Promise<void> {
  // Keep unused enum import references asserted for sanity.
  assert(MODEL_DEVIATION_GOUGE === 1 && MODEL_DEVIATION_INTENDED_LEFTOVER === 2 && MODEL_DEVIATION_UNINTENDED_LEFTOVER === 3, 'deviation constants')
  await testRoundEndedEAgainstOracleAndExported()
  await testMissingStrokeDroppedPassAndGouge()
  await testWidthLimitedAndDepthLimited()
  await testClosedLineAndIsland()
  await testOverlappingOpsAndDifferentSubtract()
  await testArcBulgeOverlapOnlyVCarve()
  await testUnrelatedPocketSkipsCeilingAndProfileStockMask()
  await testPureCutExampleOp0018AndOp0019()
  await testRegionLimitedVCarve()
  await testFlatBottomUnchangedAndCancellation()
  console.log('vcarveModelTarget tests passed')
}

main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
