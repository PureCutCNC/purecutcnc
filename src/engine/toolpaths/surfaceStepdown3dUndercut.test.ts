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
 * A free-standing model's 3D rough stays out from under its own undercuts.
 *
 * The resolver protects a level with the model sections sampled at the rough
 * levels. A lip those samples miss, lying wholly between two of them or above
 * the first one, was in none, and a model with no related pocket or containing
 * add never took the cumulative keep-out that adds each slab's shadow, so the
 * cutter ran under the lip and through it.
 *
 * The fixture is a square frame around a through opening with one lip
 * overhanging the opening from its -X wall, the lip's underside sloped so no
 * flat face earns it a level of its own. Three placements: above the first
 * level (stock to leave axially keeps the top plateau from being a level, so
 * nothing samples the model above the first level's protection plane), wholly
 * between two levels, and on the outside of the frame where the lip is the
 * model's own outline.
 *
 * Run with: npx tsx src/engine/toolpaths/surfaceStepdown3dUndercut.test.ts
 */

import { defaultTool, newProject, rectProfile, type Operation, type Project, type SketchFeature, type Tool } from '../../types/project'
import { serializeImportedMesh } from '../importedMesh'
import { generateRoughSurfaceToolpath } from './roughSurface'
import { pointInClipperPaths } from './modelProtection'
import { resolve3DSurfaceStepdown } from './surfaceStepdown3d'
import type { ToolpathMove } from './types'
import { projectWithFeatures } from '../../test/projectFixtures'

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

const TOOL_DIAMETER = 3.175
const TOOL_RADIUS = TOOL_DIAMETER / 2
const RADIAL_LEAVE = 0.2
const FRAME_SIDE = 20
const FRAME_TOP_Z = 6
const OPENING_MIN = 6
const OPENING_MAX = 14
const LIP_REACH = 2
const STEPDOWN = 2

type Corner = [number, number, number]
interface Rect { minX: number; minY: number; maxX: number; maxY: number }

/** A closed hexahedron from its lower and upper quads, each counter-clockwise seen from above. */
function appendHexahedron(vertices: number[], indices: number[], lower: Corner[], upper: Corner[]): void {
  const offset = vertices.length / 3
  for (const corner of [...lower, ...upper]) vertices.push(...corner)
  const faces = [
    [0, 2, 1], [0, 3, 2],
    [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4],
    [1, 2, 6], [1, 6, 5],
    [2, 3, 7], [2, 7, 6],
    [3, 0, 4], [3, 4, 7],
  ]
  for (const face of faces) indices.push(offset + face[0], offset + face[1], offset + face[2])
}

function appendBox(vertices: number[], indices: number[], rect: Rect, minZ: number, maxZ: number): void {
  const quad = (z: number): Corner[] => [
    [rect.minX, rect.minY, z], [rect.maxX, rect.minY, z], [rect.maxX, rect.maxY, z], [rect.minX, rect.maxY, z],
  ]
  appendHexahedron(vertices, indices, quad(minZ), quad(maxZ))
}

/**
 * A lip over `rect` whose underside climbs from `rootZ` at the wall it grows
 * from (`rootAtMinX` says which side that is) to `tipZ`, and whose top sits at
 * `topZ`.
 */
function appendLip(
  vertices: number[], indices: number[], rect: Rect, rootAtMinX: boolean, rootZ: number, tipZ: number, topZ: number,
): void {
  const zAtMinX = rootAtMinX ? rootZ : tipZ
  const zAtMaxX = rootAtMinX ? tipZ : rootZ
  appendHexahedron(vertices, indices, [
    [rect.minX, rect.minY, zAtMinX], [rect.maxX, rect.minY, zAtMaxX], [rect.maxX, rect.maxY, zAtMaxX], [rect.minX, rect.maxY, zAtMinX],
  ], [
    [rect.minX, rect.minY, topZ], [rect.maxX, rect.minY, topZ], [rect.maxX, rect.maxY, topZ], [rect.minX, rect.maxY, topZ],
  ])
}

function makeTool(): Tool {
  return {
    ...defaultTool('mm', 1),
    id: 'tool1',
    name: '3.175 mm flat endmill',
    type: 'flat_endmill',
    diameter: TOOL_DIAMETER,
    defaultStepdown: STEPDOWN,
    defaultStepover: 0.4,
    maxCutDepth: 20,
  }
}

function makeRoughOperation(stockToLeaveAxial: number): Operation {
  return {
    id: 'rough1',
    name: 'Rough surface',
    kind: 'rough_surface',
    pass: 'rough',
    enabled: true,
    showToolpath: true,
    debugToolpath: false,
    target: { source: 'features', featureIds: ['model1'] },
    toolRef: 'tool1',
    stepdown: STEPDOWN,
    stepover: 0.4,
    feed: 800,
    plungeFeed: 300,
    rpm: 18000,
    pocketPattern: 'offset',
    pocketAngle: 0,
    stockToLeaveRadial: RADIAL_LEAVE,
    stockToLeaveAxial,
    finishWalls: true,
    finishFloor: true,
    carveDepth: 1,
    maxCarveDepth: 1,
    cutDirection: 'conventional',
    machiningOrder: 'level_first',
  } as unknown as Operation
}

interface LipFixture {
  project: Project
  operation: Operation
  /** Plan shadow of the lip. */
  lip: Rect
  lipTopZ: number
}

/**
 * The frame, with a lip over `lip` between `rootZ`/`tipZ` (underside) and
 * `topZ`. `silhouette` is the model's stored outline.
 */
function makeLipProject(
  name: string, lip: Rect, rootAtMinX: boolean, rootZ: number, tipZ: number, topZ: number,
  stockToLeaveAxial: number, silhouette: Rect,
): LipFixture {
  const vertices: number[] = []
  const indices: number[] = []
  // Four bars around the opening. They meet on vertical faces only, so the
  // frame adds no horizontal face between its bottom and its top.
  appendBox(vertices, indices, { minX: 0, minY: 0, maxX: OPENING_MIN, maxY: FRAME_SIDE }, 0, FRAME_TOP_Z)
  appendBox(vertices, indices, { minX: OPENING_MAX, minY: 0, maxX: FRAME_SIDE, maxY: FRAME_SIDE }, 0, FRAME_TOP_Z)
  appendBox(vertices, indices, { minX: OPENING_MIN, minY: 0, maxX: OPENING_MAX, maxY: OPENING_MIN }, 0, FRAME_TOP_Z)
  appendBox(vertices, indices, { minX: OPENING_MIN, minY: OPENING_MAX, maxX: OPENING_MAX, maxY: FRAME_SIDE }, 0, FRAME_TOP_Z)
  appendLip(vertices, indices, lip, rootAtMinX, rootZ, tipZ, topZ)

  const assetId = `${name}-mesh`
  const model: SketchFeature = {
    id: 'model1',
    name: 'Model STL',
    kind: 'stl',
    folderId: null,
    stl: {
      format: 'stl',
      meshAssetId: assetId,
      scale: 1,
      axisSwap: 'none',
      silhouettePaths: [[
        { x: silhouette.minX, y: silhouette.minY },
        { x: silhouette.maxX, y: silhouette.minY },
        { x: silhouette.maxX, y: silhouette.maxY },
        { x: silhouette.minX, y: silhouette.maxY },
      ]],
    },
    sketch: {
      profile: rectProfile(silhouette.minX, silhouette.minY, silhouette.maxX - silhouette.minX, silhouette.maxY - silhouette.minY),
      origin: { x: 0, y: 0 },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
    operation: 'model',
    z_top: FRAME_TOP_Z,
    z_bottom: 0,
    visible: true,
    locked: false,
  } as unknown as SketchFeature

  const project = projectWithFeatures({
    ...newProject(`surface3d-undercut-${name}`, 'mm'),
    tools: [makeTool()],
    modelAssets: {
      [assetId]: serializeImportedMesh({
        positions: new Float32Array(vertices),
        index: new Uint32Array(indices),
        bounds: {
          minX: silhouette.minX, maxX: silhouette.maxX, minY: silhouette.minY, maxY: silhouette.maxY,
          minZ: 0, maxZ: FRAME_TOP_Z,
        },
      }, 'stl'),
    },
  }, [model])
  project.stock.thickness = FRAME_TOP_Z
  return { project, operation: makeRoughOperation(stockToLeaveAxial), lip, lipTopZ: topZ }
}

const FRAME_OUTLINE: Rect = { minX: 0, minY: 0, maxX: FRAME_SIDE, maxY: FRAME_SIDE }
const INNER_LIP: Rect = { minX: OPENING_MIN, minY: OPENING_MIN, maxX: OPENING_MIN + LIP_REACH, maxY: OPENING_MAX }
const OUTER_LIP: Rect = { minX: FRAME_SIDE, minY: OPENING_MIN, maxX: FRAME_SIDE + LIP_REACH, maxY: OPENING_MAX }

/** Distance from the segment a-b to `rect`, zero when they touch. */
function segmentRectDistance(a: { x: number; y: number }, b: { x: number; y: number }, rect: Rect): number {
  const pointDistance = (x: number, y: number): number => Math.hypot(
    Math.max(rect.minX - x, 0, x - rect.maxX),
    Math.max(rect.minY - y, 0, y - rect.maxY),
  )
  const segmentDistance = (px: number, py: number): number => {
    const dx = b.x - a.x, dy = b.y - a.y
    const lengthSquared = dx * dx + dy * dy
    const t = lengthSquared > 0 ? Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / lengthSquared)) : 0
    return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy))
  }
  // Both are convex: unless the segment enters the rectangle, the distance is
  // attained at a segment endpoint or at a rectangle corner.
  let best = Math.min(pointDistance(a.x, a.y), pointDistance(b.x, b.y))
  const steps = 64
  for (let i = 1; i < steps && best > 0; i += 1) {
    const t = i / steps
    best = Math.min(best, pointDistance(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t))
  }
  for (const [x, y] of [[rect.minX, rect.minY], [rect.maxX, rect.minY], [rect.maxX, rect.maxY], [rect.minX, rect.maxY]]) {
    best = Math.min(best, segmentDistance(x, y))
  }
  return best
}

/** Moves whose tool is below the top of the lip, so that reaching over it cuts it. */
function movesBelow(moves: ToolpathMove[], z: number): ToolpathMove[] {
  return moves.filter((move) => Math.min(move.from.z, move.to.z) < z - 1e-6)
}

function closestApproach(moves: ToolpathMove[], rect: Rect): number {
  return moves.reduce((least, move) => Math.min(least, segmentRectDistance(move.from, move.to, rect)), Infinity)
}

/**
 * No level may clear under the lip, and no move below the lip's top may bring
 * the cutter closer to its shadow than the radius plus the stock to leave.
 */
function assertLipIsKeptOut(label: string, fixture: LipFixture, probes: Array<{ x: number; y: number }>): ToolpathMove[] {
  const { project, operation, lip, lipTopZ } = fixture
  const resolved = resolve3DSurfaceStepdown(project, operation)
  assert(resolved.ok, `${label}: the resolver succeeds`)
  if (!resolved.ok) return []
  const below = resolved.resolved.levels.filter((level) => level.z < lipTopZ - 1e-6)
  assert(below.length > 0, `${label}: there is a level below the top of the lip`)
  for (const level of below) {
    for (const probe of probes) {
      assert(
        !pointInClipperPaths(level.clearablePaths, probe),
        `${label}: level Z=${level.z} clears (${probe.x}, ${probe.y}), which lies under the lip`,
      )
    }
  }

  const result = generateRoughSurfaceToolpath(project, operation)
  const moves = movesBelow(result.moves, lipTopZ)
  assert(moves.some((move) => move.kind === 'cut'), `${label}: something is cut below the top of the lip`)
  const reach = TOOL_RADIUS + RADIAL_LEAVE
  const approach = closestApproach(moves, lip)
  assert(
    approach >= reach - 1e-6,
    `${label}: a move below the lip's top comes within ${approach.toFixed(4)} mm of its shadow, the cutter needs ${reach.toFixed(4)} mm`,
  )
  return moves
}

function testLipAboveFirstLevel(): void {
  console.log('Testing a lip above the first rough level is kept out at every level...')
  // Stock to leave 0.5: levels Z 4, 2 and 0.5, protecting from Z 3.5 down. The
  // lip spans Z 5 to 6, the model's top, so no level samples it.
  const fixture = makeLipProject('above-first-level', INNER_LIP, true, 5, 5.8, FRAME_TOP_Z, 0.5, FRAME_OUTLINE)
  const moves = assertLipIsKeptOut('lip above first level', fixture, [{ x: 7, y: 10 }, { x: 7.9, y: 6.5 }])
  // Not vacuous: the opening beside the lip is still cut.
  assert(
    moves.some((move) => move.kind === 'cut' && move.to.x > OPENING_MIN + LIP_REACH && move.to.x < OPENING_MAX
      && move.to.y > OPENING_MIN && move.to.y < OPENING_MAX),
    'lip above first level: the opening beside the lip is still roughed',
  )
}

function testLipBetweenLevels(): void {
  console.log('Testing a lip wholly between two rough levels is kept out below it...')
  // Levels Z 6, 4, 2 and 0. The lip spans Z 2.4 to 3.6 with a sloped top too,
  // so neither Z 4 nor Z 2 samples it and no flat face adds a level.
  const fixture = makeLipProject('between-levels', INNER_LIP, true, 2.4, 3.4, 3.6, 0, FRAME_OUTLINE)
  const moves = assertLipIsKeptOut('lip between levels', fixture, [{ x: 7, y: 10 }, { x: 7.9, y: 6.5 }])
  assert(
    moves.some((move) => move.kind === 'cut' && move.to.x > OPENING_MIN + LIP_REACH && move.to.x < OPENING_MAX
      && move.to.y > OPENING_MIN && move.to.y < OPENING_MAX),
    'lip between levels: the opening beside the lip is still roughed',
  )
}

function testLipOnTheOutline(): void {
  console.log('Testing a lip that is the model outline keeps its outside wall pass...')
  // The same lip on the outside of the frame: its shadow is part of the stored
  // outline, and the band the outside wall pass runs in is measured from that
  // outline. The keep-out is grown past the true shadow, so the band has to
  // move out with it or the pass along the lip is lost.
  const silhouette: Rect = { minX: 0, minY: 0, maxX: FRAME_SIDE + LIP_REACH, maxY: FRAME_SIDE }
  const fixture = makeLipProject('outline', OUTER_LIP, false, 5, 5.8, FRAME_TOP_Z, 0.5, silhouette)
  const moves = assertLipIsKeptOut('lip on the outline', fixture, [{ x: 21, y: 10 }, { x: 21.9, y: 13.5 }])
  const reach = TOOL_RADIUS + RADIAL_LEAVE
  const alongLip = moves.filter((move) => move.kind === 'cut'
    && move.from.x > OUTER_LIP.maxX && move.to.x > OUTER_LIP.maxX
    && Math.min(move.from.y, move.to.y) < OUTER_LIP.maxY && Math.max(move.from.y, move.to.y) > OUTER_LIP.minY)
  assert(alongLip.length > 0, 'lip on the outline: the outside wall pass still runs along the lip')
  const approach = closestApproach(alongLip, OUTER_LIP)
  assert(
    approach < reach + 0.1,
    `lip on the outline: the outside wall pass stands ${approach.toFixed(4)} mm off the lip, expected about ${reach.toFixed(4)} mm`,
  )
}

function testModelWithoutUndercutIsUnchanged(): void {
  console.log('Testing a model without an undercut resolves the same levels...')
  // The frame alone: a lip of no reach. Every level's clearable area must be
  // what the sections alone give, which for straight walls is the outline band
  // plus the opening.
  const flat: Rect = { minX: OPENING_MIN, minY: OPENING_MIN, maxX: OPENING_MIN, maxY: OPENING_MAX }
  const fixture = makeLipProject('no-undercut', flat, true, 5, 5.8, FRAME_TOP_Z, 0.5, FRAME_OUTLINE)
  const resolved = resolve3DSurfaceStepdown(fixture.project, fixture.operation)
  assert(resolved.ok, 'no undercut: the resolver succeeds')
  if (!resolved.ok) return
  assert(resolved.resolved.levels.length === 3, `no undercut: three levels, got ${resolved.resolved.levels.length}`)
  for (const level of resolved.resolved.levels) {
    assert(pointInClipperPaths(level.clearablePaths, { x: OPENING_MIN + 0.01, y: 10 }), `no undercut: Z=${level.z} clears the opening to its wall`)
    assert(!pointInClipperPaths(level.clearablePaths, { x: OPENING_MIN - 0.01, y: 10 }), `no undercut: Z=${level.z} keeps the frame`)
  }
}

testLipAboveFirstLevel()
testLipBetweenLevels()
testLipOnTheOutline()
testModelWithoutUndercutIsUnchanged()
console.log('All surfaceStepdown3d undercut tests passed.')
