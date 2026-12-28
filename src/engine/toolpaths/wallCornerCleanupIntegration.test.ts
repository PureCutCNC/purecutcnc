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

import { readFileSync } from 'node:fs'

import { rectProfile, type CutDirection, type Point, type Project } from '../../types/project'
import { roundedRectProfile } from '../../store/helpers/cannedRectProfiles'
import { normalizeProject } from '../../store/helpers/projectFormat'
import { applyContourDirection } from './geometry'
import { cutOffsetRegionRecursive, generatePocketToolpath } from './pocket'
import type { ResolvedPocketRegion, ToolpathMove } from './types'

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

function planarCuts(moves: ToolpathMove[], z: number): ToolpathMove[] {
  return moves.filter((move) =>
    move.kind === 'cut'
    && Math.abs(move.from.z - z) <= 1e-9
    && Math.abs(move.to.z - z) <= 1e-9
    && Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y) > 1e-9)
}

function pointSegmentDistance(point: Point, from: Point, to: Point): number {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const lengthSquared = dx * dx + dy * dy
  if (lengthSquared <= 1e-18) return Math.hypot(point.x - from.x, point.y - from.y)
  const t = Math.max(0, Math.min(1,
    ((point.x - from.x) * dx + (point.y - from.y) * dy) / lengthSquared))
  return Math.hypot(point.x - (from.x + dx * t), point.y - (from.y + dy * t))
}

function cutDistance(point: Point, cuts: ToolpathMove[]): number {
  return Math.min(...cuts.map((move) => pointSegmentDistance(point, move.from, move.to)))
}

function denseContourSamples(contour: Point[], spacing: number): Point[] {
  const samples: Point[] = []
  for (let index = 0; index < contour.length; index += 1) {
    const from = contour[index]
    const to = contour[(index + 1) % contour.length]
    const count = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / spacing))
    for (let sample = 0; sample < count; sample += 1) {
      const t = sample / count
      samples.push({ x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t })
    }
  }
  return samples
}

function emitRoot(
  region: ResolvedPocketRegion,
  direction: CutDirection,
  smoothRadius: number | undefined,
  cleanup: boolean,
): ToolpathMove[] {
  const moves: ToolpathMove[] = []
  cutOffsetRegionRecursive(
    moves,
    region,
    -1,
    5,
    100,
    'mm',
    10,
    null,
    direction,
    undefined,
    'outer-first',
    smoothRadius,
    undefined,
    undefined,
    undefined,
    cleanup ? { enabled: true } : undefined,
  )
  return moves
}

function testRootRingRoundsAndCleans(direction: CutDirection): void {
  const outer: Point[] = [
    { x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 20 }, { x: 0, y: 20 },
  ]
  const region: ResolvedPocketRegion = {
    outer, islands: [], targetFeatureIds: [], islandFeatureIds: [],
  }
  const legacyCuts = planarCuts(emitRoot(region, direction, 8, false), -1)
  const cleanupCuts = planarCuts(emitRoot(region, direction, 8, true), -1)
  assert(legacyCuts.length === 4, `${direction}: legacy root remains the four sharp sides`)
  assert(cleanupCuts.length > legacyCuts.length, `${direction}: rounded root adds transition and cleanup motion`)
  const directedSource = applyContourDirection([outer], direction)[0]
  for (const sample of denseContourSamples(directedSource, 0.2)) {
    assert(cutDistance(sample, cleanupCuts) <= 1e-7,
      `${direction}: cleanup retains the exact legacy wall-centre coverage`)
  }
}

function testDisabledIsByteIdentical(): void {
  const region: ResolvedPocketRegion = {
    outer: [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 20 }, { x: 0, y: 20 }],
    islands: [],
    targetFeatureIds: [],
    islandFeatureIds: [],
  }
  const absent = emitRoot(region, 'conventional', undefined, false)
  const explicitlyNoCleanup = emitRoot(region, 'conventional', undefined, true)
  assert(JSON.stringify(absent) === JSON.stringify(explicitlyNoCleanup),
    'no smoothing radius keeps the legacy stream byte-identical')
}

/**
 * The wall ring rounds only when the operation asks for it. Rounding it costs
 * the coverage the wall needs, so it is paired with a cleanup loop and priced
 * in cycle time; that is a decision for the job, not a default. The interior
 * rings are governed by `roundOutsideCorners` alone and must not move with it.
 */
function testWallCleanupIsOptIn(): void {
  const project = normalizeProject(
    JSON.parse(readFileSync('src/engine/test-fixtures/pocket-feed-reduction.camj', 'utf8')) as Project,
  )
  const operation = project.operations.find((candidate) => candidate.kind === 'pocket')
  assert(operation !== undefined, 'the fixture must contain a pocket operation')
  assert(operation.roundOutsideCorners === true, 'the fixture rounds corners')

  const { cleanWallCorners: _absent, ...withoutField } = operation
  const off = generatePocketToolpath(project, withoutField)
  const explicitlyOff = generatePocketToolpath(project, { ...operation, cleanWallCorners: false })
  const on = generatePocketToolpath(project, { ...operation, cleanWallCorners: true })

  assert(JSON.stringify(off.moves) === JSON.stringify(explicitlyOff.moves),
    'a missing flag and an explicit false produce the same stream')

  // The wall ring's own corners: sharp when the cleanup is off, and reached by
  // a transition when it is on. Four corners of the tool-centre rectangle.
  const corners: Point[] = [
    { x: 0.625, y: 0.625 }, { x: 3.375, y: 0.625 },
    { x: 0.625, y: 2.375 }, { x: 3.375, y: 2.375 },
  ]
  const touches = (moves: ToolpathMove[], point: Point): boolean => moves.some((move) =>
    move.kind === 'cut' && Math.hypot(move.to.x - point.x, move.to.y - point.y) <= 1e-9)
  for (const corner of corners) {
    assert(touches(off.moves, corner),
      'with the cleanup off the wall ring drives into its sharp corner')
  }
  const offCuts = off.moves.filter((move) => move.kind === 'cut').length
  const onCuts = on.moves.filter((move) => move.kind === 'cut').length
  assert(onCuts > offCuts, `enabling the cleanup adds motion (${offCuts} -> ${onCuts})`)

  // The flag moves the wall ring and nothing else. The fixture's pocket is
  // 0.5..3.5 x 0.5..2.5, so its wall ring rides at one tool radius (0.125) and
  // the next ring in at 0.205; anything beyond halfway between them belongs to
  // the interior, and every one of those moves must be untouched.
  const toWall = (x: number, y: number): number => Math.min(
    Math.abs(x - 0.5), Math.abs(3.5 - x), Math.abs(y - 0.5), Math.abs(2.5 - y),
  )
  // Both endpoints, not the midpoint: the link that hands off from the wall
  // ring has one end on it and legitimately moves when the wall ring does.
  const interior = (moves: ToolpathMove[]): ToolpathMove[] => moves.filter((move) =>
    move.kind === 'cut'
    && toWall(move.from.x, move.from.y) > 0.165
    && toWall(move.to.x, move.to.y) > 0.165)
  // Subset, not equality: the wall cleanup loops swing a radius inward and so
  // land in the interior half of the split themselves. What must hold is that
  // every interior move the flag-off stream cuts is still cut with the flag on
  // — the flag adds wall motion and rewrites nothing.
  const key = (move: ToolpathMove): string =>
    `${move.from.x},${move.from.y}->${move.to.x},${move.to.y}`
  const interiorOff = interior(off.moves)
  const onKeys = new Set(on.moves.filter((move) => move.kind === 'cut').map(key))
  assert(interiorOff.length > 400,
    `the interior actually has motion to compare (${interiorOff.length})`)
  const missing = interiorOff.filter((move) => !onKeys.has(key(move)))
  // The one thing that legitimately moves with the wall ring is the link that
  // hands off to it: change what a link arrives at and its shape follows. Such
  // a move travels toward the wall. An interior *ring* move does not, so a flag
  // that reached the interior rings would show up here immediately.
  assert(missing.every((move) =>
    toWall(move.to.x, move.to.y) < toWall(move.from.x, move.from.y) - 1e-9),
  `the wall flag touches only links heading for the wall (${missing.length} of ${interiorOff.length} moves)`)
  assert(missing.length <= 4,
    `and only a handful of them (${missing.length})`)

  // And the interior answers to roundOutsideCorners on its own.
  const unrounded = generatePocketToolpath(project, { ...operation, roundOutsideCorners: false, cleanWallCorners: true })
  assert(interior(unrounded.moves).length < interiorOff.length / 4,
    'clearing roundOutsideCorners collapses the interior regardless of the wall flag')
}

/**
 * The finish pass rounds and cleans its WALL CONTOUR, not its outermost floor
 * ring (issue #622).
 *
 * `cleanWallCorners` is labelled "Round wall corners" and its tooltip promises
 * it "rounds the ring that defines the wall, cleaning each corner immediately
 * afterwards so the wall keeps its full coverage". In a finish pass the ring
 * that defines the wall is the wall contour, cut in its own block. The control
 * used to land on the floor tree's root instead -- one stepover inside the wall
 * path -- so the outermost floor ring gained arcs and cleanup loops while the
 * wall contour stayed a sharp mitered rectangle in every variant.
 */
function testFinishWallContourIsRounded(): void {
  const project = normalizeProject(
    JSON.parse(readFileSync('src/engine/test-fixtures/pocket-finish-island-leftover.camj', 'utf8')) as Project,
  )
  const finish = project.operations.find(
    (operation) => operation.kind === 'pocket' && operation.pass === 'finish' && operation.enabled !== false,
  )
  assert(finish !== undefined, 'the fixture must carry a finish pocket')
  assert(finish.roundOutsideCorners === true, 'the fixture must have rounding on for the control to apply')

  const off = generatePocketToolpath(project, { ...finish, cleanWallCorners: false })
  const on = generatePocketToolpath(project, { ...finish, cleanWallCorners: true })

  // The wall contour is the outermost cut: at the tool-centre inset it reaches
  // further out than anything the floor cuts. Measure how far the emitted path
  // extends, and how much motion lives out there.
  const extent = (moves: ToolpathMove[]): number => Math.max(
    ...moves.filter((move) => move.kind === 'cut').flatMap((move) => [
      Math.abs(move.from.x), Math.abs(move.to.x), Math.abs(move.from.y), Math.abs(move.to.y),
    ]),
  )
  assert(
    Math.abs(extent(off.moves) - extent(on.moves)) <= 1e-6,
    'turning the control on must not move the wall path outward or inward',
  )

  const wallBand = (moves: ToolpathMove[]): ToolpathMove[] => {
    const limit = extent(moves) - 1e-3
    return moves.filter((move) => move.kind === 'cut'
      && [move.from.x, move.to.x, move.from.y, move.to.y].some((value) => Math.abs(value) >= limit))
  }
  const wallOff = wallBand(off.moves).length
  const wallOn = wallBand(on.moves).length
  assert(
    wallOn > wallOff,
    `the wall contour must gain rounding and cleanup motion when the control is on, got ${wallOff} -> ${wallOn} moves`,
  )

  // And the total cut grows: the cleanup loops are extra motion, not a
  // redistribution of the floor's.
  const cutLength = (moves: ToolpathMove[]): number => moves
    .filter((move) => move.kind === 'cut')
    .reduce((sum, move) => sum + Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y), 0)
  assert(
    cutLength(on.moves) > cutLength(off.moves),
    'the cleanup loops must add cut motion',
  )
  console.log('   finish wall contour rounds and cleans when the control is on: PASSED')
}

function makeMmPocketProject(
  pockets: Array<{ id: string; profile: Project['stock']['profile'] }>,
  stockW: number,
  stockH: number,
  cutDirection: CutDirection = 'conventional',
): Project {
  const featureDefinitions: Record<string, unknown> = {}
  const features: unknown[] = []
  const featureTree: unknown[] = []
  const featureIds: string[] = []
  for (const pocket of pockets) {
    const defId = `def-${pocket.id}`
    featureDefinitions[defId] = {
      id: defId,
      kind: 'rect',
      profile: pocket.profile,
      dimensions: [],
      text: null,
      stl: null,
      operation: 'subtract',
    }
    features.push({
      id: pocket.id,
      name: pocket.id,
      definitionId: defId,
      transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
      constraints: [],
      z_top: 10,
      z_bottom: 8,
      folderId: null,
      visible: true,
      locked: false,
    })
    featureTree.push({ type: 'feature', featureId: pocket.id })
    featureIds.push(pocket.id)
  }
  return normalizeProject({
    version: '3.0',
    meta: {
      name: 'wall-corner-1534',
      created: '2026-12-28T00:00:00.000Z',
      modified: '2026-12-28T00:00:00.000Z',
      units: 'mm',
      showFeatureInfo: true,
      showDimensions: true,
      copyMode: 'reference',
      maxTravelZ: 30,
      operationClearanceZ: 5,
      clampClearanceXY: 2,
      clampClearanceZ: 5,
      machineDefinitions: [],
      selectedMachineId: null,
    },
    grid: {
      extent: 200,
      majorSpacing: 10,
      minorSpacing: 1,
      snapEnabled: true,
      snapIncrement: 1,
      visible: true,
    },
    stock: {
      profile: rectProfile(0, 0, stockW, stockH),
      thickness: 10,
      material: 'aluminum_6061',
      color: '#b9a83c',
      visible: true,
      origin: { x: 0, y: 0 },
    },
    origin: { name: 'Origin', x: 0, y: stockH, z: 10, visible: true },
    backdrop: null,
    dimensions: {},
    annotations: [],
    modelAssets: {},
    featureDefinitions,
    features,
    featureFolders: [],
    featureTree,
    global_constraints: [],
    tools: [
      {
        id: 't1',
        name: '4 mm flat',
        units: 'mm',
        type: 'flat_endmill',
        diameter: 4,
        vBitAngle: null,
        flutes: 2,
        material: 'carbide',
        defaultRpm: 18000,
        defaultFeed: 800,
        defaultPlungeFeed: 300,
        defaultStepdown: 2,
        defaultStepover: 0.3,
        maxCutDepth: 10,
        alreadyImported: false,
      },
    ],
    operations: [
      {
        id: 'op1',
        name: 'Pocket',
        description: '',
        kind: 'pocket',
        pass: 'rough',
        enabled: true,
        showToolpath: true,
        debugToolpath: false,
        target: { source: 'features', featureIds },
        toolRef: 't1',
        stepdown: 2,
        stepover: 0.3,
        feed: 800,
        plungeFeed: 300,
        rpm: 18000,
        pocketPattern: 'offset',
        pocketAngle: 0,
        pocketSlotFeedPercent: 60,
        pocketFeedReduction: 'none',
        roundOutsideCorners: true,
        cleanWallCorners: true,
        cornerRelief: 'none',
        stockToLeaveRadial: 0,
        stockToLeaveAxial: 0,
        finishWalls: true,
        finishFloor: true,
        carveDepth: 1,
        maxCarveDepth: 1,
        cutDirection,
        machiningOrder: 'feature_first',
        waterlineAdaptiveRefinement: true,
        waterlineMicroStepover: 0.08,
        waterlineRefinementThreshold: 0,
        waterlineMaxRingsPerBand: 0,
        waterlineTipStepdown: 0,
        arcFittingEnabled: false,
      },
    ],
    tabs: [],
    clamps: [],
    ai_history: [],
  } as unknown as Project)
}

function testIdenticalRoundedRectPocketsGetSameWallLoops(): void {
  const project = makeMmPocketProject([
    { id: 'p1', profile: roundedRectProfile({ x: 8, y: 10 }, { x: 30, y: 72 }, 1.99) },
    { id: 'p2', profile: roundedRectProfile({ x: 100, y: 10 }, { x: 122, y: 72 }, 1.99) },
  ], 140, 85)
  const result = generatePocketToolpath(project, project.operations[0])
  assert(
    !result.warnings.some((warning) => warning.code === 'pocketWallCornerCleanupFallback'),
    `expected no wall cleanup fallback warning, got ${JSON.stringify(result.warnings)}`,
  )
  const nearCornerCount = (cx: number, cy: number): number => result.moves.filter((move) =>
    move.kind === 'cut'
    && (Math.hypot(move.to.x - cx, move.to.y - cy) <= 1.5 || Math.hypot(move.from.x - cx, move.from.y - cy) <= 1.5),
  ).length
  const corners: Point[] = [
    { x: 10, y: 12 }, { x: 28, y: 12 }, { x: 28, y: 70 }, { x: 10, y: 70 },
    { x: 102, y: 12 }, { x: 120, y: 12 }, { x: 120, y: 70 }, { x: 102, y: 70 },
  ]
  const counts = corners.map((corner) => nearCornerCount(corner.x, corner.y))
  for (let index = 0; index < corners.length; index += 1) {
    assert(
      counts[index] >= 20,
      `corner ${index} (${corners[index].x},${corners[index].y}) must get a cleanup loop, got ${counts[index]} cut moves`,
    )
    assert(
      counts[index] === counts[0],
      `all 8 identical corners must get identical loop counts, got ${JSON.stringify(counts)}`,
    )
  }

  // Single-pocket runs at x=8 and x=100 must emit the same move count.
  const p1 = makeMmPocketProject([{ id: 'p1', profile: roundedRectProfile({ x: 8, y: 10 }, { x: 30, y: 72 }, 1.99) }], 140, 85)
  const p2 = makeMmPocketProject([{ id: 'p2', profile: roundedRectProfile({ x: 100, y: 10 }, { x: 122, y: 72 }, 1.99) }], 140, 85)
  const r1 = generatePocketToolpath(p1, p1.operations[0])
  const r2 = generatePocketToolpath(p2, p2.operations[0])
  assert(
    r1.moves.length === r2.moves.length,
    `identical pockets at x=8 and x=100 must match move counts (${r1.moves.length} vs ${r2.moves.length})`,
  )
  console.log('   identical rounded-rect pockets at x=8 and x=100 get all 8 loops: PASSED')
}

function testNotchedPocketReflexCornerRaisesNoWarning(): void {
  const notchedProfile: Project['stock']['profile'] = {
    start: { x: 10, y: 10 },
    segments: [
      { type: 'line', to: { x: 50, y: 10 } },
      { type: 'line', to: { x: 50, y: 30 } },
      { type: 'line', to: { x: 30, y: 30 } },
      { type: 'line', to: { x: 30, y: 50 } },
      { type: 'line', to: { x: 10, y: 50 } },
      { type: 'line', to: { x: 10, y: 10 } },
    ],
    closed: true,
  }
  for (const direction of ['conventional', 'climb'] as const) {
    const project = makeMmPocketProject([{ id: 'notch', profile: notchedProfile }], 60, 60, direction)
    const result = generatePocketToolpath(project, project.operations[0])
    assert(
      !result.warnings.some((warning) => warning.code === 'pocketWallCornerCleanupFallback'),
      `${direction}: notched pocket with only reflex corners declined must not warn`,
    )
  }
  console.log('   notched pocket reflex-only skipped corners raise no warning: PASSED')
}

testRootRingRoundsAndCleans('conventional')
testRootRingRoundsAndCleans('climb')
testDisabledIsByteIdentical()
testWallCleanupIsOptIn()
testFinishWallContourIsRounded()
testIdenticalRoundedRectPocketsGetSameWallLoops()
testNotchedPocketReflexCornerRaisesNoWarning()
console.log('wallCornerCleanup integration tests: PASSED')
