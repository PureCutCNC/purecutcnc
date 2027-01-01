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
 * End-to-end toolpath verification for tapered ball endmills (`tapered_ball_endmill`).
 *
 * Run with: npx tsx src/engine/toolpaths/taperedBallToolpaths.test.ts
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  defaultTool,
  newProject,
  rectProfile,
  type Operation,
  type PocketPattern,
  type Project,
  type SketchFeature,
  type Tool,
} from '../../types/project'
import {
  taperedBallGeometry,
  taperedBallReach,
  taperedBallSurfaceOffset,
  type TaperedBallProfile,
} from '../../taperedBallGeometry'
import { defaultOperationForTarget } from '../../store/helpers/operationDefaults'
import { projectWithFeatures } from '../../test/projectFixtures'
import { generateFinishSurfaceToolpath } from './finishSurface'
import { cutterProfileToolError, normalizeToolForProject } from './geometry'
import { computeOperationToolpath } from './generateOperation'
import { finishScallopHeightIsValid, finishScallopSpacing, finishScallopWaterlineStepdown } from './scallopHeight'
import { warningSeverity } from './warningCodes'
import { BUNDLED_DEFINITIONS } from '../gcode/definitions'
import { validateMachineDefinition } from '../gcode/types'
import { runPostProcessor } from '../gcode/postprocessor'
import { activeSetup } from '../../store/helpers/activeFace'
import { syncProjectSetups } from '../../store/helpers/setups'
import { runVerification } from '../../app/verify/verifyRun'
import { VERIFY_COMPARISONS } from '../../app/verify/verifyRequest'
import { simulateOperationHeightfield } from '../simulation/replay'
import type { NormalizedTool, ToolpathMove } from './types'
import { loadImportedTriangleMesh } from '../importedMesh'
import { buildExactCutterSupport } from './exactCutterSupport'
import { buildHeightMap } from './finishSurfaceParallel'
import { applyMoveToGrid } from '../simulation/replay'
import { compileScalarGlsl } from '../simulation/glslScalar.testSupport'
import { WINNER_CUT_GLSL, WINNER_NO_CUT } from '../simulation/winnerShader'
import { moveToolCutLength, moveToolUniform } from '../simulation/winnerShading'
import type { SimulationGrid } from '../simulation/types'

type Vertex = readonly [number, number, number]

function pushTriangle(lines: string[], a: Vertex, b: Vertex, c: Vertex): void {
  lines.push('  facet normal 0 0 0', '    outer loop')
  lines.push(`      vertex ${a[0]} ${a[1]} ${a[2]}`)
  lines.push(`      vertex ${b[0]} ${b[1]} ${b[2]}`)
  lines.push(`      vertex ${c[0]} ${c[1]} ${c[2]}`)
  lines.push('    endloop', '  endfacet')
}

function pushQuadUp(lines: string[], x0: number, y0: number, x1: number, y1: number, z: number): void {
  pushTriangle(lines, [x0, y0, z], [x1, y0, z], [x1, y1, z])
  pushTriangle(lines, [x0, y0, z], [x1, y1, z], [x0, y1, z])
}

function pushWall(lines: string[], top: Vertex[], base: Vertex[]): void {
  for (let k = 0; k < top.length; k += 1) {
    const next = (k + 1) % top.length
    pushTriangle(lines, top[k], base[k], base[next])
    pushTriangle(lines, top[k], base[next], top[next])
  }
}

function squareRing(cx: number, cy: number, half: number, z: number): Vertex[] {
  return [
    [cx - half, cy - half, z],
    [cx + half, cy - half, z],
    [cx + half, cy + half, z],
    [cx - half, cy + half, z],
  ]
}

function stlFromLines(name: string, lines: string[]): string {
  const stl = [`solid ${name}`, ...lines, `endsolid ${name}`].join('\n')
  return `data:model/stl;base64,${Buffer.from(stl, 'utf8').toString('base64')}`
}

/** Frustum with ~85° steep walls from baseZ to topZ on a flat floor. */
function steepWallMesaStl(span: number, baseZ: number, topZ: number, topHalf: number, wallSlope: number, offsetX = 0, offsetY = 0): string {
  const cx = offsetX + span / 2
  const cy = offsetY + span / 2
  const footHalf = topHalf + wallSlope * (topZ - baseZ)
  const lines: string[] = []
  pushQuadUp(lines, offsetX, offsetY, offsetX + span, offsetY + span, baseZ)
  const topRing = squareRing(cx, cy, topHalf, topZ)
  const footRing = squareRing(cx, cy, footHalf, baseZ)
  pushQuadUp(lines, cx - topHalf, cy - topHalf, cx + topHalf, cy + topHalf, topZ)
  pushWall(lines, topRing, footRing)
  return stlFromLines('steep-mesa', lines)
}

/** Pedestal with an overhanging upper ledge (wider at Z=5..7 than the Z=0..5 neck). */
function overhangingLedgeStl(span: number): string {
  const cx = span / 2
  const cy = span / 2
  const neckHalf = 3.0
  const ledgeHalf = 6.0
  const lines: string[] = []
  pushQuadUp(lines, 0, 0, span, span, 0)
  // Neck Z = 0..5
  pushWall(lines, squareRing(cx, cy, neckHalf, 5), squareRing(cx, cy, neckHalf, 0))
  // Overhang underside Z = 5 (from neckHalf out to ledgeHalf)
  pushWall(lines, squareRing(cx, cy, ledgeHalf, 5), squareRing(cx, cy, neckHalf, 5))
  // Ledge side Z = 5..7
  pushWall(lines, squareRing(cx, cy, ledgeHalf, 7), squareRing(cx, cy, ledgeHalf, 5))
  // Ledge top Z = 7
  pushQuadUp(lines, cx - ledgeHalf, cy - ledgeHalf, cx + ledgeHalf, cy + ledgeHalf, 7)
  return stlFromLines('overhang-ledge', lines)
}

/** Flat base with a sharp narrow ridge crest between cell centres. */
function sharpRidgeStl(span: number, ridgeX: number, baseZ: number, crestZ: number): string {
  const lines: string[] = []
  const halfBase = 0.08
  pushQuadUp(lines, 0, 0, span, span, baseZ)
  const y0 = 2
  const y1 = span - 2
  pushTriangle(lines, [ridgeX - halfBase, y0, baseZ], [ridgeX, y0, crestZ], [ridgeX, y1, crestZ])
  pushTriangle(lines, [ridgeX - halfBase, y0, baseZ], [ridgeX, y1, crestZ], [ridgeX - halfBase, y1, baseZ])
  pushTriangle(lines, [ridgeX, y0, crestZ], [ridgeX + halfBase, y0, baseZ], [ridgeX + halfBase, y1, baseZ])
  pushTriangle(lines, [ridgeX, y0, crestZ], [ridgeX + halfBase, y1, baseZ], [ridgeX, y1, crestZ])
  pushTriangle(lines, [ridgeX - halfBase, y0, baseZ], [ridgeX + halfBase, y0, baseZ], [ridgeX, y0, crestZ])
  pushTriangle(lines, [ridgeX + halfBase, y1, baseZ], [ridgeX - halfBase, y1, baseZ], [ridgeX, y1, crestZ])
  return stlFromLines('sharp-ridge', lines)
}

function makeTaperedBallTool(
  diameter: number,
  tipRadius: number,
  taperAngle: number,
  cuttingLength: number,
): Tool {
  return {
    ...defaultTool('mm', 1),
    id: 'tool-tapered',
    name: 'Tapered Ball',
    type: 'tapered_ball_endmill',
    diameter,
    tipRadius,
    taperAngle,
    cuttingLength,
    vBitAngle: null,
    defaultStepover: 0.25,
    defaultStepdown: 1.0,
  }
}

function makeRectFeature(
  id: string,
  name: string,
  operation: SketchFeature['operation'],
  x: number,
  y: number,
  w: number,
  h: number,
  zTop: number,
  zBottom: number,
): SketchFeature {
  return {
    id,
    name,
    kind: 'rect',
    operation,
    visible: true,
    locked: false,
    folderId: null,
    sketch: {
      profile: rectProfile(x, y, w, h),
      origin: { x: 0, y: 0 },
      orientationAngle: 0,
      constraints: [],
      dimensions: [],
    },
    z_top: zTop,
    z_bottom: zBottom,
    authoringFace: 'top',
  }
}

function makeModelProject(
  stlDataUrl: string,
  span: number,
  stockTopZ: number,
  tool: Tool,
  options: {
    extraFeatures?: SketchFeature[]
    modelRect?: readonly [number, number, number, number]
    modelTopZ?: number
    projectName?: string
  } = {},
): { project: Project; modelId: string } {
  const [mx, my, mw, mh] = options.modelRect ?? [0, 0, span, span]
  const modelFeature: SketchFeature = {
    ...makeRectFeature('model-1', 'ReliefModel', 'model', mx, my, mw, mh, options.modelTopZ ?? stockTopZ, 0),
    kind: 'stl',
    stl: {
      format: 'stl',
      fileData: stlDataUrl,
      scale: 1,
      axisSwap: 'none',
      silhouettePaths: [[
        { x: mx, y: my },
        { x: mx + mw, y: my },
        { x: mx + mw, y: my + mh },
        { x: mx, y: my + mh },
      ]],
    },
  }
  const base = newProject(options.projectName ?? 'tapered-ball-test', 'mm')
  const withFeatures = {
    ...projectWithFeatures(
      {
        ...base,
        stock: {
          ...base.stock,
          profile: rectProfile(0, 0, span, span),
          thickness: stockTopZ,
        },
        tools: [tool],
      },
      [...(options.extraFeatures ?? []), modelFeature],
    ),
    tools: [tool],
  }
  return { project: withFeatures, modelId: 'model-1' }
}

function makeRetainedWallProject(stl: string, tool: Tool, projectName = 'retained-tapered'): { project: Project; modelId: string } {
  return makeModelProject(stl, 30, 10, tool, {
    projectName,
    modelRect: [7, 7, 16, 16],
    modelTopZ: 5,
    extraFeatures: [
      makeRectFeature('plate', 'Plate', 'add', 0, 0, 30, 30, 10, 0),
      makeRectFeature('pocket', 'Pocket', 'subtract', 5, 5, 20, 20, 10, 0),
    ],
  })
}

function makeFinishOp(
  project: Project,
  modelId: string,
  pattern: PocketPattern,
  overrides: Partial<Operation> = {},
): Operation {
  const base = defaultOperationForTarget(
    project,
    'finish_surface',
    'finish',
    { source: 'features', featureIds: [modelId] },
    0,
  )
  return {
    ...base,
    pocketPattern: pattern,
    finishScallopHeight: 0,
    stepover: 0.25,
    stepdown: 1.0,
    waterlineAdaptiveRefinement: true,
    ...overrides,
  }
}

/** Independent analytic solid check against a steep frustum mesa. */
function mesaSolidMinTipZ(
  x: number,
  y: number,
  cx: number,
  cy: number,
  baseZ: number,
  topZ: number,
  topHalf: number,
  wallSlope: number,
  profile: TaperedBallProfile,
): number {
  let minTip = baseZ
  // Evaluate solid height over dense polar disk of radius profile.outerRadius.
  const radSteps = 32
  const angSteps = 72
  const maxSlopeHeight = topZ - baseZ
  const checkPoint = (px: number, py: number, r: number): void => {
    const dx = Math.abs(px - cx)
    const dy = Math.abs(py - cy)
    const dInf = Math.max(dx, dy)
    let surfaceZ = baseZ
    if (dInf <= topHalf) {
      surfaceZ = topZ
    } else if (wallSlope > 0) {
      const footHalf = topHalf + wallSlope * maxSlopeHeight
      if (dInf < footHalf) {
        surfaceZ = topZ - (dInf - topHalf) / wallSlope
      }
    }
    const offset = r <= profile.fluteTopRadius ? taperedBallSurfaceOffset(profile, r) : profile.cuttingLength
    const required = surfaceZ - offset
    if (required > minTip) minTip = required
  }
  checkPoint(x, y, 0)
  for (let ri = 1; ri <= radSteps; ri += 1) {
    const r = (profile.outerRadius * ri) / radSteps
    for (let ai = 0; ai < angSteps; ai += 1) {
      const theta = (2 * Math.PI * ai) / angSteps
      checkPoint(x + r * Math.cos(theta), y + r * Math.sin(theta), r)
    }
  }
  return minTip
}

/** Check all non-rapid moves against a solid Z lower bound function. */
function maxGougeAcrossMoves(
  moves: ToolpathMove[],
  solidMinTipZ: (x: number, y: number) => number,
  sampleStep = 0.15,
): number {
  let worstGouge = 0
  for (const move of moves) {
    if (move.kind === 'rapid') continue
    const len = Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y)
    const steps = Math.max(1, Math.ceil(len / sampleStep))
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps
      const x = move.from.x + (move.to.x - move.from.x) * t
      const y = move.from.y + (move.to.y - move.from.y) * t
      const z = move.from.z + (move.to.z - move.from.z) * t
      const gouge = solidMinTipZ(x, y) - z
      if (gouge > worstGouge) worstGouge = gouge
    }
  }
  return worstGouge
}

test('Parallel, Constant Scallop, and Waterline respect 85-deg cone flank clearance (Waterline does not collapse to r_tip)', () => {
  const span = 24
  const baseZ = 0
  const topZ = 10
  const topHalf = 4
  const wallSlope = Math.tan((5 * Math.PI) / 180) // 85-deg wall matching 5-deg taper
  const stl = steepWallMesaStl(span, baseZ, topZ, topHalf, wallSlope)
  const tool = makeTaperedBallTool(6.35, 0.79375, 5, 25)
  const profile = taperedBallGeometry(tool)!
  const { project, modelId } = makeModelProject(stl, span, topZ, tool)
  const solidZ = (x: number, y: number) =>
    mesaSolidMinTipZ(x, y, span / 2, span / 2, baseZ, topZ, topHalf, wallSlope, profile)

  for (const pattern of ['parallel', 'constant_scallop', 'waterline'] as const) {
    const op = makeFinishOp(project, modelId, pattern, { stepdown: 1.0 })
    const result = generateFinishSurfaceToolpath(project, op)
    const cuts = result.moves.filter((m) => m.kind === 'cut')
    assert(cuts.length > 0, `${pattern} must emit cut moves`)
    const gouge = maxGougeAcrossMoves(result.moves, solidZ, 0.1)
    assert(gouge < 0.05, `${pattern} must not gouge 85-deg wall (worst gouge ${gouge.toFixed(4)} mm)`)
  }

  // Explicitly prove Waterline uses multi-level cone-flank reach (~1.51 mm at z=1),
  // NOT single-slice tipRadius (~0.79 mm), which would gouge > 1.5 mm into a vertical/85-deg wall.
  const waterlineOp = makeFinishOp(project, modelId, 'waterline', { stepdown: 1.0 })
  const waterlineRes = generateFinishSurfaceToolpath(project, waterlineOp)
  const lowCuts = waterlineRes.moves.filter((m) => m.kind === 'cut' && Math.abs(m.from.z - 1.0) < 0.25 && Math.abs(m.to.z - 1.0) < 0.25)
  assert(lowCuts.length > 0, 'waterline must emit rings near z = 1.0')
  const minClearanceFromTopEdge = lowCuts.reduce((min, m) => {
    const d = Math.max(Math.abs(m.from.x - span / 2), Math.abs(m.from.y - span / 2)) - topHalf
    return Math.min(min, d)
  }, Infinity)
  const expectedConeOffsetFromTop = taperedBallReach(profile, 9) - wallSlope * 9
  assert(
    minClearanceFromTopEdge >= expectedConeOffsetFromTop - 0.08,
    `waterline z=1 ring clearance ${minClearanceFromTopEdge.toFixed(4)} must clear cone flank (${expectedConeOffsetFromTop.toFixed(4)}), not single-slice r_tip`,
  )
})

test('Waterline multi-level envelope clears overhanging ledges between coarse stepdowns', () => {
  const span = 24
  const stl = overhangingLedgeStl(span)
  const tool = makeTaperedBallTool(6.35, 0.79375, 5, 25)
  const profile = taperedBallGeometry(tool)!
  const { project, modelId } = makeModelProject(stl, span, 7, tool)
  const op = makeFinishOp(project, modelId, 'waterline', { stepdown: 2.0 })
  const result = generateFinishSurfaceToolpath(project, op)
  const cuts = result.moves.filter((m) => m.kind === 'cut')
  assert(cuts.length > 0, 'waterline must emit cuts around overhanging ledge')

  // Below the overhang (z < 4.5), every point along every cut move must clear the [6, 18] x [6, 18] ledge by reach(7 - z)
  const cx = span / 2
  const cy = span / 2
  const ledgeHalf = 6.0
  const lowCuts = cuts.filter((m) => m.from.z < 4.5 && m.to.z < 4.5)
  assert(lowCuts.length > 0, 'must emit rings below the overhanging ledge')
  for (const m of lowCuts) {
    const len = Math.hypot(m.to.x - m.from.x, m.to.y - m.from.y)
    const steps = Math.max(1, Math.ceil(len / 0.1))
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps
      const x = m.from.x + (m.to.x - m.from.x) * t
      const y = m.from.y + (m.to.y - m.from.y) * t
      const z = m.from.z + (m.to.z - m.from.z) * t
      const dx = Math.max(0, Math.abs(x - cx) - ledgeHalf)
      const dy = Math.max(0, Math.abs(y - cy) - ledgeHalf)
      const dist = Math.hypot(dx, dy)
      const minDist = taperedBallReach(profile, 7 - z) - 0.05
      assert(dist >= minDist, `cut at z=${z.toFixed(2)} dist=${dist.toFixed(3)} must clear overhang reach ${minDist.toFixed(3)}`)
    }
  }
})

test('Parallel, Constant Scallop, and Waterline protect sub-cell sharp ridges', () => {
  const span = 16
  // Place ridge crest at 8.09 (between cell centres)
  const stl = sharpRidgeStl(span, 8.09, 0, 4)
  const tool = makeTaperedBallTool(6.35, 0.79375, 5, 25)
  const profile = taperedBallGeometry(tool)!
  const { project, modelId } = makeModelProject(stl, span, 4, tool)
  const ridgeSolidZ = (x: number, y: number): number => {
    // Check dense samples around (x, y) against the ridge triangle prism at x = 8.09, y in [2, 14]
    let minZ = 0
    for (let ri = 0; ri <= 16; ri += 1) {
      const r = (profile.outerRadius * ri) / 16
      for (let ai = 0; ai < 36; ai += 1) {
        const theta = (2 * Math.PI * ai) / 36
        const px = x + r * Math.cos(theta)
        const py = y + r * Math.sin(theta)
        if (py >= 2 && py <= 14 && Math.abs(px - 8.09) <= 0.08) {
          const surfaceZ = 4 * (1 - Math.abs(px - 8.09) / 0.08)
          const offset = r <= profile.fluteTopRadius ? taperedBallSurfaceOffset(profile, r) : profile.cuttingLength
          minZ = Math.max(minZ, surfaceZ - offset)
        }
      }
    }
    return minZ
  }

  for (const pattern of ['parallel', 'constant_scallop', 'waterline'] as const) {
    const op = makeFinishOp(project, modelId, pattern, { stepdown: 0.5 })
    const result = generateFinishSurfaceToolpath(project, op)
    const cuts = result.moves.filter((m) => m.kind === 'cut')
    assert(cuts.length > 0, `${pattern} must emit cuts on ridge model`)
    const gouge = maxGougeAcrossMoves(result.moves, ridgeSolidZ, 0.05)
    assert(gouge < 0.05, `${pattern} must not gouge sub-cell sharp ridge (gouge=${gouge.toFixed(4)})`)
  }
})

test('Retained 2.5D pocket walls enforce taperedBallReach clearance (#773)', () => {
  const stl = steepWallMesaStl(16, 0, 5, 3, 0, 7, 7)
  const tool = makeTaperedBallTool(6.35, 0.79375, 5, 25)
  const profile = taperedBallGeometry(tool)!

  // Base plate covers 0..30 at Z=0..10; pocket subtract opens [5, 25] x [5, 25] at Z=0..10.
  const { project } = makeRetainedWallProject(stl, tool)

  for (const pattern of ['parallel', 'constant_scallop', 'waterline'] as const) {
    const op = makeFinishOp(project, 'model-1', pattern, { stepdown: 1.0 })
    const result = generateFinishSurfaceToolpath(project, op)
    const cuts = result.moves.filter((m) => m.kind === 'cut')
    assert(cuts.length > 0, `${pattern} must cut inside pocket`)
    for (const m of cuts) {
      for (const p of [m.from, m.to]) {
        if (p.z < 9.999) {
          const reqClearance = taperedBallReach(profile, 10 - p.z) - 0.01
          const wallDist = Math.min(p.x - 5, 25 - p.x, p.y - 5, 25 - p.y)
          assert(
            wallDist >= reqClearance,
            `${pattern} cut at (${p.x.toFixed(3)},${p.y.toFixed(3)},${p.z.toFixed(3)}) wallDist=${wallDist.toFixed(4)} < reach=${reqClearance.toFixed(4)}`,
          )
        }
      }
    }
  }
})

test('Short-flute tapered ball emits taperedBallShankClearance and lifts above z - cuttingLength; long flute stays quiet', () => {
  const span = 24
  const stl = steepWallMesaStl(span, 0, 10, 4, 0)
  // cuttingLength = 4 mm < full cone height, so fluteTopRadius < outerRadius = 3.175 mm
  const shortTool = makeTaperedBallTool(6.35, 0.79375, 5, 4)
  const { project: shortProj, modelId } = makeModelProject(stl, span, 10, shortTool)

  for (const pattern of ['parallel', 'constant_scallop', 'waterline'] as const) {
    const op = makeFinishOp(shortProj, modelId, pattern, { stepdown: 1.0 })
    const res = generateFinishSurfaceToolpath(shortProj, op)
    assert(
      res.warnings.some((w) => w.code === 'taperedBallShankClearance'),
      `${pattern} must warn taperedBallShankClearance when shank lifts above cuttingLength`,
    )
    // Within outerRadius (3.175) of the top=10 mesa [8, 16] x [8, 16], tip cannot sit below 10 - 4 = 6
    const cx = span / 2
    for (const m of res.moves) {
      if (m.kind !== 'cut') continue
      for (const p of [m.from, m.to]) {
        const dx = Math.max(0, Math.abs(p.x - cx) - 4)
        const dy = Math.max(0, Math.abs(p.y - cx) - 4)
        if (Math.hypot(dx, dy) < 3.1) {
          assert(p.z >= 6 - 0.05, `${pattern} shank clearance violated at d=${Math.hypot(dx, dy).toFixed(3)}, z=${p.z.toFixed(3)}`)
        }
      }
    }
  }

  // Control: long flute (cuttingLength = 30 mm > wall height 10 mm) does not trigger shank clearance.
  const longTool = makeTaperedBallTool(6.35, 0.79375, 5, 30)
  const { project: longProj } = makeModelProject(stl, span, 10, longTool)
  for (const pattern of ['parallel', 'constant_scallop', 'waterline'] as const) {
    const op = makeFinishOp(longProj, modelId, pattern, { stepdown: 1.0 })
    const res = generateFinishSurfaceToolpath(longProj, op)
    assert(
      !res.warnings.some((w) => w.code === 'taperedBallShankClearance'),
      `${pattern} long-flute control must not warn taperedBallShankClearance`,
    )
  }
})

test('Scallop height, stepover scaling, and fail-closed validation use tipRadius and reject invalid tapered-ball tools', () => {
  const tool = makeTaperedBallTool(6.35, 0.79375, 5, 25)
  const validOp = { finishScallopHeight: 0.25 } as Operation
  assert.equal(finishScallopHeightIsValid(validOp, tool), true)
  assert.notEqual(finishScallopSpacing(validOp, tool), null)
  assert.notEqual(finishScallopWaterlineStepdown(validOp, tool), null)

  // Above tipRadius (0.79375) but below shank radius (3.175) must be invalid!
  const invalidScallopOp = { finishScallopHeight: 0.9 } as Operation
  assert.equal(finishScallopHeightIsValid(invalidScallopOp, tool), false)
  assert.equal(finishScallopSpacing(invalidScallopOp, tool), null)

  const span = 20
  const stl = steepWallMesaStl(span, 0, 5, 4, 0.5)
  const { project, modelId } = makeModelProject(stl, span, 5, tool)
  const opBadScallop = makeFinishOp(project, modelId, 'parallel', { finishScallopHeight: 0.9 })
  const badScallopRes = generateFinishSurfaceToolpath(project, opBadScallop)
  assert.equal(badScallopRes.moves.length, 0)
  assert.equal(badScallopRes.warnings[0]?.code, 'finishScallopHeightOutOfRange')

  // Parallel spacing with finishScallopHeight=0 and stepover=0.5 should be 0.5 * (2 * tipRadius) ≈ 0.79375,
  // NOT 0.5 * 6.35 = 3.175!
  const opStep = makeFinishOp(project, modelId, 'parallel', { finishScallopHeight: 0, stepover: 0.5 })
  const stepRes = generateFinishSurfaceToolpath(project, opStep)
  const ySet = new Set(stepRes.moves.filter((m) => m.kind === 'cut' && Math.abs(m.from.y - m.to.y) < 1e-6).map((m) => Number(m.from.y.toFixed(4))))
  assert(ySet.size >= 15, `expected fine tip-scaled scanlines (~${(span / 0.79375).toFixed(0)}), got ${ySet.size}`)

  // Invalid tapered-ball tool geometry fails closed with taperedBallInvalidGeometry (error severity, blocks export).
  assert.equal(warningSeverity('taperedBallInvalidGeometry'), 'error')
  const grbl = validateMachineDefinition(structuredClone(BUNDLED_DEFINITIONS.find(({ id }) => id === 'grbl')!))
  for (const brokenTool of [
    { ...tool, tipRadius: 5.0 }, // tipRadius > outerRadius
    { ...tool, diameter: 0 }, // non-positive shank diameter
    { ...tool, taperAngle: 0 }, // invalid taper angle
  ] as Tool[]) {
    const { project: brokenProj } = makeModelProject(stl, span, 5, brokenTool)
    const brokenOp = makeFinishOp(brokenProj, modelId, 'parallel')
    const syncedBroken = syncProjectSetups({ ...brokenProj, operations: [brokenOp] })
    const opWithSetup = syncedBroken.operations[0]!
    assert.equal(cutterProfileToolError(syncedBroken, opWithSetup)?.code, 'taperedBallInvalidGeometry')
    const env = computeOperationToolpath(syncedBroken, opWithSetup)
    assert.equal(env?.result.moves.length, 0)
    assert.equal(env?.result.warnings[0]?.code, 'taperedBallInvalidGeometry')
    const directRes = generateFinishSurfaceToolpath(syncedBroken, opWithSetup)
    assert.equal(directRes.moves.length, 0)
    assert.equal(directRes.warnings[0]?.code, 'taperedBallInvalidGeometry')
    const posted = runPostProcessor({
      project: syncedBroken,
      operations: [{
        operation: opWithSetup,
        tool: normalizeToolForProject(brokenTool, syncedBroken),
        toolpath: directRes,
      }],
      definition: grbl,
      options: { emitToolChanges: true, emitCoolant: false },
    })
    assert(
      posted.warnings.some((w) => w.code === 'taperedBallInvalidGeometry'),
      `postprocessor must emit taperedBallInvalidGeometry for invalid tool (${JSON.stringify(brokenTool)})`,
    )
    assert(
      !posted.warnings.some((w) => w.code === 'toolDiameterPositive'),
      'invalid tapered-ball tool must not reuse toolDiameterPositive',
    )
  }
})

function independentTaperedBallOffset(profile: TaperedBallProfile, radialDistance: number): number {
  const rOuter = profile.outerRadius
  const rTip = profile.tipRadius
  const betaRad = (profile.taperAngle * Math.PI) / 180
  const sinB = Math.sin(betaRad)
  const cosB = Math.cos(betaRad)
  const cotB = cosB / sinB
  const dTan = rTip * cosB
  const zApex = rTip * (1 - 1 / sinB)
  const d = Math.min(rOuter, Math.max(0, radialDistance))
  if (d <= dTan) {
    return rTip - Math.sqrt(Math.max(0, rTip * rTip - d * d))
  }
  return Math.min(profile.cuttingLength, zApex + cotB * d)
}

/**
 * Independent 4,000-point sampled 3D solid drop oracle (50 radial x 80 angular
 * polar samples = 4,000 disk points + 4,000-step edge samples) over a mesh.
 */
function sampled3dSolidDropOracle4000(
  mesh: { positions: Float32Array; index: Uint32Array },
  x: number,
  y: number,
  profile: TaperedBallProfile,
): number {
  const rOuter = profile.outerRadius
  const rSq = rOuter * rOuter
  const { positions, index } = mesh
  const triCount = Math.floor(index.length / 3)
  let best = Number.NEGATIVE_INFINITY
  const edgeSteps = 4000
  const radialSteps = 50
  const angularSteps = 80
  for (let t = 0; t < triCount; t += 1) {
    const a = index[t * 3] * 3
    const b = index[t * 3 + 1] * 3
    const c = index[t * 3 + 2] * 3
    const ax = positions[a], ay = positions[a + 1], az = positions[a + 2]
    const bx = positions[b], by = positions[b + 1], bz = positions[b + 2]
    const cx = positions[c], cy = positions[c + 1], cz = positions[c + 2]
    const minX = Math.min(ax, bx, cx), maxX = Math.max(ax, bx, cx)
    const minY = Math.min(ay, by, cy), maxY = Math.max(ay, by, cy)
    if (x + rOuter < minX || x - rOuter > maxX || y + rOuter < minY || y - rOuter > maxY) continue

    const sampleEdge = (px: number, py: number, pz: number, qx: number, qy: number, qz: number): void => {
      for (let i = 0; i <= edgeSteps; i += 1) {
        const s = i / edgeSteps
        const ex = px + (qx - px) * s
        const ey = py + (qy - py) * s
        const ez = pz + (qz - pz) * s
        const dSq = (ex - x) * (ex - x) + (ey - y) * (ey - y)
        if (dSq <= rSq) {
          const z = ez - independentTaperedBallOffset(profile, Math.sqrt(dSq))
          if (z > best) best = z
        }
      }
    }
    sampleEdge(ax, ay, az, bx, by, bz)
    sampleEdge(bx, by, bz, cx, cy, cz)
    sampleEdge(cx, cy, cz, ax, ay, az)

    const v0x = bx - ax, v0y = by - ay
    const v1x = cx - ax, v1y = cy - ay
    const det = v0x * v1y - v1x * v0y
    if (Math.abs(det) <= 1e-12) continue
    const samplePt = (px: number, py: number, r: number): void => {
      const dx = px - ax, dy = py - ay
      const u = (dx * v1y - v1x * dy) / det
      const v = (v0x * dy - dx * v0y) / det
      if (u >= -1e-9 && v >= -1e-9 && u + v <= 1 + 1e-9) {
        const pz = az + u * (bz - az) + v * (cz - az)
        const z = pz - independentTaperedBallOffset(profile, r)
        if (z > best) best = z
      }
    }
    samplePt(x, y, 0)
    for (let ri = 1; ri <= radialSteps; ri += 1) {
      const r = (rOuter * ri) / radialSteps
      for (let ai = 0; ai < angularSteps; ai += 1) {
        const th = (2 * Math.PI * ai) / angularSteps
        samplePt(x + r * Math.cos(th), y + r * Math.sin(th), r)
      }
    }
  }
  return best
}

/**
 * Independent 4,000-point swept 3D solid oracle along a sloped 3D move (dz != 0).
 */
function sampledSweptSolidMoveOracle4000(
  move: ToolpathMove,
  profile: TaperedBallProfile,
  px: number,
  py: number,
): number {
  const dx = move.to.x - move.from.x
  const dy = move.to.y - move.from.y
  const dz = move.to.z - move.from.z
  const rOuter = profile.outerRadius
  const rSq = rOuter * rOuter
  let minZ = Number.POSITIVE_INFINITY
  const steps = 4000
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps
    const cx = move.from.x + dx * t
    const cy = move.from.y + dy * t
    const dSq = (px - cx) * (px - cx) + (py - cy) * (py - cy)
    if (dSq <= rSq) {
      const z = move.from.z + dz * t + independentTaperedBallOffset(profile, Math.sqrt(dSq))
      if (z < minZ) minZ = z
    }
  }
  return minZ
}

function decodeStlFromDataUrl(dataUrl: string): { positions: Float32Array; index: Uint32Array } {
  const b64 = dataUrl.split(',')[1]
  const buf = Buffer.from(b64, 'base64')
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
  const mesh = loadImportedTriangleMesh('stl', ab, 'none')
  assert(mesh, 'decoded STL mesh must be non-null')
  return mesh
}

test('4,000-point sampled 3D solid oracle parity (< 1e-4) across exactCutterSupport, Parallel, Constant Scallop, Waterline, applyMoveKernel, and WINNER_CUT_GLSL', () => {
  const tool = makeTaperedBallTool(6.35, 0.79375, 5, 25)
  const profile = taperedBallGeometry(tool)!
  const normTool: NormalizedTool = {
    ...tool,
    sourceUnits: tool.units,
    radius: profile.outerRadius,
    taperedBall: profile,
  }
  const glsl = compileScalarGlsl(WINNER_CUT_GLSL)
  const winnerCutZ = glsl.winnerCutZ as (...args: Array<number | boolean>) => number
  const toolEntry = {
    toolType: 'tapered_ball_endmill' as const,
    toolRadius: profile.outerRadius,
    vBitAngle: null,
    taperedBall: profile,
  }
  const uTool = moveToolUniform(toolEntry)
  const uCutLength = moveToolCutLength(toolEntry)

  const wallSlope85 = Math.tan((5 * Math.PI) / 180)
  const scenarios: Array<{
    name: string
    stl: string
    span: number
    stockTopZ: number
    stepdown: number
    probes: ReadonlyArray<readonly [number, number]>
    retained?: boolean
  }> = [
    {
      name: '85-deg wall',
      stl: steepWallMesaStl(24, 0, 10, 4, wallSlope85),
      span: 24,
      stockTopZ: 10,
      stepdown: 1.0,
      probes: [[7.574, 6.945], [8.0, 7.0], [16.5, 12.0], [5.0, 5.0], [12.0, 12.0]],
    },
    {
      name: 'overhanging ledge',
      stl: overhangingLedgeStl(24),
      span: 24,
      stockTopZ: 7,
      stepdown: 2.0,
      probes: [[5.705, 6.152], [18.5, 12.0], [12.0, 12.0], [4.0, 4.0]],
    },
    {
      name: 'sub-cell sharp ridge',
      stl: sharpRidgeStl(16, 8.09, 0, 4),
      span: 16,
      stockTopZ: 4,
      stepdown: 0.5,
      probes: [[8.09, 8.0], [7.9, 8.0], [8.5, 8.0], [8.8862, 6.0], [3.0, 3.0]],
    },
    {
      name: '2.5D retained wall',
      stl: steepWallMesaStl(16, 0, 5, 3, 0, 7, 7),
      span: 30,
      stockTopZ: 10,
      stepdown: 1.0,
      probes: [[11.0, 11.0], [15.0, 15.0], [19.5, 15.0]],
      retained: true,
    },
  ]

  for (const scenario of scenarios) {
    const mesh = decodeStlFromDataUrl(scenario.stl)
    const hm = buildHeightMap(mesh.positions, mesh.index, { minX: 0, maxX: scenario.span, minY: 0, maxY: scenario.span }, 0.25)
    const support = buildExactCutterSupport(mesh, hm, normTool)
    assert(support, `${scenario.name}: exactCutterSupport must build`)

    for (const [qx, qy] of scenario.probes) {
      const exactZ = support.tipZAt(qx, qy, Number.NEGATIVE_INFINITY)
      const oracleZ = sampled3dSolidDropOracle4000(mesh, qx, qy, profile)
      assert(
        Math.abs(exactZ - oracleZ) < 1e-4,
        `${scenario.name} exactCutterSupport (${qx},${qy})=${exactZ} vs 4000-pt oracle=${oracleZ}`,
      )
    }

    const { project } = scenario.retained
      ? makeRetainedWallProject(scenario.stl, tool, 'oracle-4000')
      : makeModelProject(scenario.stl, scenario.span, scenario.stockTopZ, tool, { projectName: 'oracle-4000' })

    for (const pattern of ['parallel', 'constant_scallop', 'waterline'] as const) {
      const op = makeFinishOp(project, 'model-1', pattern, { stepdown: scenario.stepdown })
      const res = generateFinishSurfaceToolpath(project, op)
      const slopedMoves = res.moves.filter(
        (m) => m.kind === 'cut' && Math.abs(m.to.z - m.from.z) > 1e-3 && Math.hypot(m.to.x - m.from.x, m.to.y - m.from.y) > 1e-3,
      )
      assert(slopedMoves.length > 0, `${scenario.name} ${pattern} must emit sloped 3D moves (dz != 0)`)

      // Check move endpoints against 4,000-point solid oracle (cliff/wall/ridge protection).
      let worstEndpointGouge = 0
      const endpointStride = Math.max(1, Math.floor(slopedMoves.length / 20))
      for (let mi = 0; mi < slopedMoves.length; mi += endpointStride) {
        const m = slopedMoves[mi]
        for (const p of [m.from, m.to]) {
          const req = sampled3dSolidDropOracle4000(mesh, p.x, p.y, profile)
          if (req - p.z > worstEndpointGouge) worstEndpointGouge = req - p.z
          if (scenario.retained && p.z < 9.999) {
            const wallDist = Math.min(p.x - 5, 25 - p.x, p.y - 5, 25 - p.y)
            const reach = taperedBallReach(profile, 10 - p.z)
            assert(wallDist >= reach - 1e-2, `${scenario.name} ${pattern}: retained wall clearance violated`)
          }
        }
      }
      assert(
        worstEndpointGouge < 0.015,
        `${scenario.name} ${pattern}: endpoint gouge ${worstEndpointGouge.toFixed(6)} mm exceeds 0.015 mm vs 4,000-pt solid oracle`,
      )

      // Check < 1e-4 parity across 4,000-pt swept solid oracle, applyMoveKernel, and WINNER_CUT_GLSL on sloped 3D moves.
      let checkedSwept = 0
      const stride = Math.max(1, Math.floor(slopedMoves.length / 8))
      for (let mi = 0; mi < slopedMoves.length; mi += stride) {
        const m = slopedMoves[mi]
        const mx = 0.5 * (m.from.x + m.to.x)
        const my = 0.5 * (m.from.y + m.to.y)
        for (const [ox, oy] of [[0, 0], [0.5, 0.3], [-0.8, 0.6], [1.4, -0.7]] as const) {
          const px = mx + ox
          const py = my + oy
          const oracleZ = sampledSweptSolidMoveOracle4000(m, profile, px, py)
          if (!Number.isFinite(oracleZ)) continue
          const cell: SimulationGrid = {
            originX: px - 0.5, originY: py - 0.5, cellSize: 1, cols: 1, rows: 1, stockBottomZ: -10, stockTopZ: 100,
            topZ: new Float32Array([100]),
          }
          applyMoveToGrid(cell, m, profile.outerRadius, 'tapered_ball_endmill', null, m, 1, undefined, undefined, profile)
          const kernelZ = cell.topZ[0]
          const glslZ = winnerCutZ(
            m.from.x, m.from.y, m.from.z, m.to.x, m.to.y, m.to.z,
            uTool.x, uTool.y, uTool.z, uTool.w, uCutLength, px, py, -10, 1.0,
          )
          if (kernelZ < 100 && glslZ < WINNER_NO_CUT) {
            assert(
              Math.abs(oracleZ - kernelZ) < 1e-4,
              `${scenario.name} ${pattern}: oracle ${oracleZ} vs applyMoveKernel ${kernelZ}`,
            )
            assert(
              Math.abs(oracleZ - glslZ) < 1e-4,
              `${scenario.name} ${pattern}: oracle ${oracleZ} vs WINNER_CUT_GLSL ${glslZ}`,
            )
            assert(
              Math.abs(kernelZ - glslZ) < 1e-4,
              `${scenario.name} ${pattern}: applyMoveKernel ${kernelZ} vs WINNER_CUT_GLSL ${glslZ}`,
            )
            checkedSwept += 1
          }
        }
      }
      assert(checkedSwept > 0, `${scenario.name} ${pattern}: must verify sloped swept parity points`)
    }
  }
})

test('Waterline steep-wall cone envelope (85-deg wall + 15-deg taper & 89-deg wall + 5-deg taper) rejects single-slice r_tip and outerRadius fallback', () => {
  // 1) 85-deg wall + 15-deg taper: cone flank dictates clearance; single-slice r_tip gouges > 1.5 mm
  {
    const span = 28
    const baseZ = 0
    const topZ = 10
    const topHalf = 4
    const wallSlope = Math.tan((5 * Math.PI) / 180) // 85-deg wall
    const stl = steepWallMesaStl(span, baseZ, topZ, topHalf, wallSlope)
    const tool = makeTaperedBallTool(10, 0.79375, 15, 25)
    const profile = taperedBallGeometry(tool)!
    const { project, modelId } = makeModelProject(stl, span, topZ, tool)
    const solidZ = (x: number, y: number) =>
      mesaSolidMinTipZ(x, y, span / 2, span / 2, baseZ, topZ, topHalf, wallSlope, profile)

    const wlResult = generateFinishSurfaceToolpath(project, makeFinishOp(project, modelId, 'waterline', { stepdown: 1.0 }))
    const wlGouge = maxGougeAcrossMoves(wlResult.moves, solidZ, 0.1)
    assert(wlGouge < 0.015, `85-deg wall + 15-deg taper waterline gouge=${wlGouge.toFixed(4)} must be < 0.015 mm`)

    // Verify rings follow the 15-deg cone flank (not pushed out to outerRadius=5 mm by outerRadius fallback).
    const cx = span / 2
    const cy = span / 2
    const midFlankCuts = wlResult.moves.filter(
      (m) => m.kind === 'cut' && m.from.z > 4.5 && m.from.z < 5.5 && Math.max(Math.abs(m.from.x - cx), Math.abs(m.from.y - cy)) < 11,
    )
    assert(midFlankCuts.length > 0, '85-deg wall + 15-deg taper must emit flank cuts around z=5 (would fail if pushed out to outerRadius=5mm)')

    // Contrast: a ball endmill of radius r_tip lacks cone flank clearance and gouges > 1.5 mm
    const tipBallTool: Tool = {
      ...tool,
      type: 'ball_endmill',
      diameter: 2 * 0.79375,
      tipRadius: undefined,
      taperAngle: undefined,
    }
    const { project: ballProj, modelId: ballModelId } = makeModelProject(stl, span, topZ, tipBallTool)
    const ballResult = generateFinishSurfaceToolpath(ballProj, makeFinishOp(ballProj, ballModelId, 'waterline', { stepdown: 1.0 }))
    const ballGouge = maxGougeAcrossMoves(ballResult.moves, solidZ, 0.1)
    assert(ballGouge > 1.5, `single-slice r_tip ball on 85-deg wall + 15-deg taper must gouge > 1.5 mm (got ${ballGouge.toFixed(3)})`)
  }

  // 2) 89-deg wall + 5-deg taper with radial stockToLeave: disables exactSupport projection so
  // taperedBallCoarseConfig alone governs the ring XY offset; mutating it to undefined shifts
  // rings out to outerRadius=3.175mm (> 1.5 mm radial standoff error).
  {
    const span = 24
    const baseZ = 0
    const topZ = 10
    const topHalf = 4
    const wallSlope = Math.tan((1 * Math.PI) / 180) // 89-deg wall
    const stl = steepWallMesaStl(span, baseZ, topZ, topHalf, wallSlope)
    const tool = makeTaperedBallTool(6.35, 0.79375, 5, 25)
    const profile = taperedBallGeometry(tool)!
    const { project, modelId } = makeModelProject(stl, span, topZ, tool)
    const radialLeave = 0.05
    const op = makeFinishOp(project, modelId, 'waterline', {
      stepdown: 1.0,
      stockToLeaveRadial: radialLeave,
    })
    const wlResult = generateFinishSurfaceToolpath(project, op)
    const cx = span / 2
    const cy = span / 2
    const ringAtZ5 = wlResult.moves.filter(
      (m) => m.kind === 'cut' && Math.abs(m.from.z - 5) < 0.05 && Math.max(Math.abs(m.from.x - cx), Math.abs(m.from.y - cy)) < 10.5,
    )
    assert(ringAtZ5.length > 0, '89-deg wall + 5-deg taper must emit interior ring at z=5')
    const measuredStandOff = ringAtZ5.reduce((minD, m) => {
      const dx = Math.max(0, Math.abs(m.from.x - cx) - topHalf)
      const dy = Math.max(0, Math.abs(m.from.y - cy) - topHalf)
      return Math.min(minD, Math.hypot(dx, dy))
    }, Number.POSITIVE_INFINITY)
    const expectedStandOff = taperedBallReach(profile, topZ - 5) + radialLeave
    const radialDiff = Math.abs(measuredStandOff - expectedStandOff)
    assert(
      radialDiff < 0.15,
      `89-deg wall + 5-deg taper z=5 ring standoff ${measuredStandOff.toFixed(3)} must match cone reach ${expectedStandOff.toFixed(3)} (diff=${radialDiff.toFixed(3)}, outerRadius fallback would be ${(profile.outerRadius + radialLeave).toFixed(3)})`,
    )
  }
})

test('Waterline 85-deg wall and overhanging ledge agree across mesh, Simulation, and Verify', async () => {
  const grbl = validateMachineDefinition(structuredClone(BUNDLED_DEFINITIONS.find(({ id }) => id === 'grbl')!))
  const tool = makeTaperedBallTool(6.35, 0.79375, 5, 25)
  const wallSlope85 = Math.tan((5 * Math.PI) / 180)
  const cases = [
    {
      name: '85-deg wall',
      stl: steepWallMesaStl(24, 0, 10, 4, wallSlope85),
      span: 24,
      stockTopZ: 10,
      stepdown: 2.0,
    },
    {
      name: 'overhanging ledge',
      stl: overhangingLedgeStl(24),
      span: 24,
      stockTopZ: 7,
      stepdown: 2.0,
    },
  ]

  for (const c of cases) {
    for (const adaptive of [true, false]) {
      const label = `${c.name} (adaptive=${adaptive})`
      const { project: rawProject, modelId } = makeModelProject(c.stl, c.span, c.stockTopZ, tool, {
        projectName: `wl-verify-${c.name}-${adaptive}`,
      })
      const op = makeFinishOp(rawProject, modelId, 'waterline', {
        stepdown: c.stepdown,
        waterlineAdaptiveRefinement: adaptive,
        setupId: rawProject.activeSetupId,
        toolRef: tool.id,
        feed: 600,
        plungeFeed: 180,
        rpm: 12000,
        enabled: true,
        showToolpath: true,
      })
      const project = syncProjectSetups({ ...rawProject, operations: [op] })
      const setup = activeSetup(project)
      const syncedOp = project.operations[0]!
      const toolpath = generateFinishSurfaceToolpath(project, syncedOp)
      assert(toolpath.moves.some((m) => m.kind === 'cut'), `${label}: waterline must emit cut moves`)

      const detailCells = 120
      const sim = simulateOperationHeightfield(project, syncedOp, toolpath, { targetLongAxisCells: detailCells })
      const paths = new Map([[syncedOp.id, toolpath]])

      for (const comparison of VERIFY_COMPARISONS) {
        const verification = await runVerification({
          request: {
            project,
            setupId: project.activeSetupId,
            comparison,
            uptoOperationId: syncedOp.id,
            detailCells,
          },
          setup,
          operations: [syncedOp],
          toolpaths: paths,
          definition: grbl,
        }, { yieldNow: async () => {} })
        assert(verification !== null && verification.status === 'verified', `${label} ${comparison}: expected verified`)
        const [report] = verification.operations
        if (comparison === 'internalExported') {
          assert.equal(verification.stockComparison, 'compared', `${label}: internalExported must compare stock`)
          assert.equal(report.verdict, 'verified', `${label}: GRBL exported waterline must match internal replay`)
          assert.equal(report.findings.length, 0, `${label}: expected zero internalExported findings`)
        } else {
          const gouges = report.findings.filter((f) => f.kind === 'gouge')
          assert.equal(gouges.length, 0, `${label} ${comparison}: unexpected gouge findings: ${JSON.stringify(gouges)}`)
        }
        if (verification.display) {
          assert.equal(verification.display.grid.topZ.length, sim.grid.topZ.length, `${label} ${comparison}: grid size must match simulation`)
          let maxDiff = 0
          for (let i = 0; i < sim.grid.topZ.length; i += 1) {
            const d = Math.abs(sim.grid.topZ[i] - verification.display.grid.topZ[i])
            if (d > maxDiff) maxDiff = d
          }
          // modelInternal replays the exact internal moves; exported GRBL paths round XY to 0.001 mm,
          // which shifts the 5-deg cone flank vertically by up to 0.0005 * cot(5°) ≈ 0.0057 mm.
          const maxAllowedDiff = comparison === 'modelInternal' ? 1e-4 : 0.01
          assert(maxDiff <= maxAllowedDiff, `${label} ${comparison}: Verify display grid differs from Simulation (maxDiff=${maxDiff})`)
        }
      }
    }
  }
})

test('Ordinary ball endmill Waterline adaptive refinement keeps expanding narrow negative-area cavity contours', () => {
  // Block with a narrow sunken cavity whose sloped floor produces a negative-area
  // hole contour smaller than 2 * stepoverDistance. Negative offsets expand holes
  // outward in Clipper, so skipping them based on bbox minSpan would drop wall rings.
  const span = 24
  const cx = span / 2
  const cy = span / 2
  const lines: string[] = []
  const outerHalf = span / 2
  const mouthHalf = 5.0
  const floorHalf = 0.25 // 0.5 mm wide cavity floor < 2 * stepover (e.g. 2 * 0.4 = 0.8 mm)
  const topZ = 6
  const floorZ = 1
  // Top deck with hole opening for the cavity mouth
  const oRing = squareRing(cx, cy, outerHalf, topZ)
  const mRing = squareRing(cx, cy, mouthHalf, topZ)
  for (let k = 0; k < 4; k += 1) {
    const next = (k + 1) % 4
    pushTriangle(lines, oRing[k], oRing[next], mRing[next])
    pushTriangle(lines, oRing[k], mRing[next], mRing[k])
  }
  // Sloped cavity walls from mouth Z=6 down to narrow floor Z=1
  pushWall(lines, squareRing(cx, cy, mouthHalf, topZ), squareRing(cx, cy, floorHalf, floorZ))
  // Cavity floor Z=1
  pushQuadUp(lines, cx - floorHalf, cy - floorHalf, cx + floorHalf, cy + floorHalf, floorZ)
  const stl = stlFromLines('narrow-cavity', lines)

  const ballTool: Tool = {
    ...defaultTool('mm', 1),
    id: 'ball-cavity',
    name: 'Ball 2mm',
    type: 'ball_endmill',
    diameter: 2,
    vBitAngle: null,
    defaultStepover: 0.2,
    defaultStepdown: 1.0,
  }
  const { project, modelId } = makeModelProject(stl, span, topZ, ballTool, { projectName: 'ball-cavity-wl' })
  const op = makeFinishOp(project, modelId, 'waterline', {
    toolRef: ballTool.id,
    stepdown: 2.0,
    stepover: 0.2, // stepoverDistance = 0.4 mm -> 2 * distance = 0.8 mm > floor width 0.5 mm
    waterlineAdaptiveRefinement: true,
    waterlineMicroStepover: 0.4,
    waterlineRefinementThreshold: 0,
  })
  const res = generateFinishSurfaceToolpath(project, op)
  const cavityCuts = res.moves.filter(
    (m) => m.kind === 'cut'
      && Math.max(Math.abs(m.from.x - cx), Math.abs(m.from.y - cy)) < mouthHalf - 0.1
      && m.from.z > floorZ + 0.1
      && m.from.z < topZ - 0.1,
  )
  // Expect interior adaptive rings expanding outward up the sloped cavity wall beyond coarse levels (z=2, z=4).
  const distinctZs = new Set(cavityCuts.map((m) => m.from.z.toFixed(2)))
  assert(
    distinctZs.size > 2,
    `expected adaptive refinement to expand narrow negative-area cavity hole beyond coarse levels, got Z levels: ${[...distinctZs].join(', ')}`,
  )
})

test('A tapered ball finish cuts the same in a rotary project as in a milling project (#1603)', () => {
  const span = 20
  const tool: Tool = {
    ...defaultTool('mm', 1),
    id: 't1',
    type: 'tapered_ball_endmill',
    diameter: 6.35,
    tipRadius: 0.79375,
    taperAngle: 5,
    cuttingLength: 25,
  }
  const { project: base, modelId } = makeModelProject(steepWallMesaStl(span, 1, 6, 4, 0.0875), span, 7, tool)
  const grbl = validateMachineDefinition(structuredClone(BUNDLED_DEFINITIONS.find(({ id }) => id === 'grbl')!))
  const run = (projectType: Project['meta']['projectType'], pattern: PocketPattern, cutter: Tool = tool) => {
    const typed: Project = { ...base, tools: [cutter], meta: { ...base.meta, projectType } }
    const project = syncProjectSetups({ ...typed, operations: [makeFinishOp(typed, modelId, pattern)] })
    const operation = project.operations[0]!
    const toolpath = computeOperationToolpath(project, operation)!.result
    const posted = runPostProcessor({
      project,
      operations: [{ operation, tool: normalizeToolForProject(cutter, project), toolpath }],
      definition: grbl,
      options: { emitToolChanges: true, emitCoolant: false },
    })
    return { project, operation, toolpath, posted }
  }

  for (const pattern of ['parallel', 'constant_scallop', 'waterline'] as const) {
    const milling = run('milling', pattern)
    const rotary = run('rotary', pattern)
    assert(milling.toolpath.moves.some((move) => move.kind === 'cut'), `${pattern}: milling cuts`)
    assert.deepEqual(rotary.toolpath.moves, milling.toolpath.moves, `${pattern}: same moves`)
    assert.deepEqual(rotary.toolpath.warnings, milling.toolpath.warnings, `${pattern}: same warnings`)

    const errors = rotary.posted.warnings.filter(({ code }) => warningSeverity(code) === 'error')
    assert.deepEqual(errors, [], `${pattern}: the rotary project exports without errors`)
    const cuts = (gcode: string) => gcode.split('\n').filter((line) => /\bG0?1\b/.test(line))
    assert(cuts(rotary.posted.gcode).length > 0, `${pattern}: the rotary project exports cuts`)
    assert.deepEqual(cuts(rotary.posted.gcode), cuts(milling.posted.gcode), `${pattern}: same exported cuts`)

    const simulate = ({ project, operation, toolpath }: ReturnType<typeof run>) =>
      simulateOperationHeightfield(project, operation, toolpath, { targetLongAxisCells: 80 })
    const millingSim = simulate(milling)
    assert(millingSim.stats.removedCellCount > 0, `${pattern}: the simulation removes stock`)
    assert.deepEqual(simulate(rotary).grid.topZ, millingSim.grid.topZ, `${pattern}: same simulated surface`)
  }

  const plasma = run('plasma', 'parallel')
  assert.equal(plasma.toolpath.moves.length, 0)
  assert.equal(cutterProfileToolError(plasma.project, plasma.operation)?.code, 'noToolAssigned')

  const broken = run('rotary', 'parallel', { ...tool, taperAngle: 0 })
  assert.equal(broken.toolpath.moves.length, 0)
  assert(broken.posted.warnings.some(({ code }) => code === 'taperedBallInvalidGeometry'))
})
