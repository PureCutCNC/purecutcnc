/**
 * Copyright 2026 Franja (Frank) Povazanj
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 * http://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Coming down off a tab keeps to the plunge feed (issue #1619).
 *
 * The step back down beside a tab used to post at the full cut feed: a vertical
 * move into stock several times faster than the plunge feed the user set. What
 * matters is the F the machine reads, so these tests read exported GRBL.
 *
 * Run with: npx tsx src/engine/gcode/tabDescentFeed.test.ts
 */

import { deepStrictEqual, ok } from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { decodeProjectFormat } from '../../store/helpers/projectFormat'
import { projectWithFeatures } from '../../test/projectFixtures'
import { defaultTool, newProject, rectProfile, type Operation, type Project, type Tab, type TabShape } from '../../types/project'
import { computeOperationToolpath } from '../toolpaths/generateOperation'
import { normalizeToolForProject } from '../toolpaths/geometry'
import { applyTabsToEdgeRoute } from '../toolpaths/tabs'
import type { ToolpathMove, ToolpathResult } from '../toolpaths/types'
import { BUNDLED_DEFINITIONS } from './definitions'
import { parseGcodeMotion, type ParsedGcodeMove } from './gcodeMotionParser'
import { runPostProcessor } from './postprocessor'

const FEED = 1200
const PLUNGE = 300
/** The last posted decimal, per unit. */
const MM = 0.001
const INCH = 0.0001
const SHAPES = ['rect', 'smooth'] as const
const tool = { ...defaultTool('mm', 1), id: 't1', diameter: 6 }

function makeTab(x: number, y: number, w: number, h: number, zTop: number, shape: TabShape): Tab {
  return { id: `tab-${x}-${y}`, name: 'Tab', x, y, w, h, z_top: zTop, z_bottom: 0, visible: true, shape }
}

const route: Operation = {
  id: 'route',
  name: 'Route',
  kind: 'edge_route_outside',
  pass: 'rough',
  enabled: true,
  showToolpath: true,
  debugToolpath: false,
  target: { source: 'features', featureIds: ['part'] },
  toolRef: tool.id,
  stepdown: 4,
  stepover: 0.4,
  feed: FEED,
  plungeFeed: PLUNGE,
  rpm: 18000,
  pocketPattern: 'offset',
  pocketAngle: 0,
  roundOutsideCorners: true,
  stockToLeaveRadial: 0,
  stockToLeaveAxial: 0,
  finishWalls: true,
  finishFloor: true,
  carveDepth: 1,
  maxCarveDepth: 1,
  cutDirection: 'climb',
  machiningOrder: 'feature_first',
  edgeStrategy: 'contour',
  entryStrategy: 'plunge',
  movesBetweenCuts: 'full_retract',
  arcFittingEnabled: true,
}

/** A 100 x 80 part (or opening) in a 12 mm sheet, with a tab on each long side. */
function sheet(kind: Operation['kind'], shape: TabShape | null): Project {
  const inside = kind === 'edge_route_inside'
  const base = newProject('Tab descent feed', 'mm')
  return {
    ...projectWithFeatures({
      ...base,
      stock: {
        profile: rectProfile(0, 0, 160, 140),
        thickness: 12,
        material: 'plywood',
        color: '#b9a83c',
        visible: true,
        origin: { x: 0, y: 0 },
      },
      origin: { name: 'Origin', x: 0, y: 140, z: 12, visible: true },
      tools: [tool],
      meta: { ...base.meta, operationClearanceZ: 5 },
    }, [{
      id: 'part',
      name: 'Part',
      kind: 'rect',
      folderId: null,
      sketch: { profile: rectProfile(30, 30, 100, 80), origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
      operation: inside ? 'subtract' : 'add',
      z_top: 12,
      z_bottom: 0,
      visible: true,
      locked: false,
    }]),
    tabs: shape === null ? [] : [
      makeTab(74, inside ? 30 : 24, 12, 6, 4, shape),
      makeTab(74, inside ? 104 : 110, 12, 6, 4, shape),
    ],
  }
}

function load(stem: string): Project {
  const text = readFileSync(new URL(`../test-fixtures/${stem}.camj`, import.meta.url), 'utf8')
  return decodeProjectFormat(JSON.parse(text)).project
}

function generate(project: Project, operation: Operation): ToolpathResult {
  const envelope = computeOperationToolpath({ ...project, operations: [operation] }, operation)
  ok(envelope, `${operation.kind} must generate`)
  return envelope.result
}

function posted(project: Project, operation: Operation, toolpath = generate(project, operation)): ParsedGcodeMove[] {
  const definition = BUNDLED_DEFINITIONS.find(({ id }) => id === 'grbl')
  const record = project.tools.find(({ id }) => id === operation.toolRef)
  ok(definition && record)
  const { gcode } = runPostProcessor({
    project,
    definition,
    operations: [{ operation, tool: normalizeToolForProject(record, project), toolpath }],
    options: { emitToolChanges: false, emitCoolant: false },
  })
  const parsed = parseGcodeMotion(gcode, 'ij', ';', '')
  deepStrictEqual(parsed.status, 'verified', parsed.warnings.join('\n'))
  return parsed.moves
}

interface Descent {
  end: string
  vertical: boolean
  feed: number
  drop: number
  /** How fast the tool goes down, in program units per minute. */
  down: number
}

function descents(moves: ParsedGcodeMove[]): Descent[] {
  const found: Descent[] = []
  for (const move of moves) {
    const drop = move.from.z - move.to.z
    if (move.kind === 'rapid' || drop <= 1e-6) continue
    ok(move.feed !== undefined, 'every fed move carries a feed')
    const xy = Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y)
    found.push({
      end: `${move.to.x},${move.to.y},${move.to.z}`,
      vertical: xy < 1e-6,
      feed: move.feed,
      drop,
      down: move.feed * drop / Math.hypot(xy, drop),
    })
  }
  return found
}

/**
 * Each end is posted to 0.001 mm or 0.0001 in, so a very short sloped move can
 * read fast by that much of its drop. `assertHeld` checks the unrounded path.
 */
const tooFast = (found: Descent[], operation: Operation, rounding: number): Descent[] => found.filter(({ down, feed, drop, vertical }) => (
  vertical ? feed > operation.plungeFeed * 1.001 : down * Math.max(0, drop - rounding) / drop > operation.plungeFeed * 1.001
))

/** No fed move of the toolpath itself goes down faster than the plunge feed. */
function assertHeld(moves: ToolpathMove[], operation: Operation, label: string): void {
  for (const { kind, from, to, feedScale } of moves) {
    const drop = from.z - to.z
    if (kind === 'rapid' || kind === 'plunge' || drop <= 1e-6) continue
    const distance = Math.hypot(to.x - from.x, to.y - from.y, drop)
    const down = operation.feed * (feedScale ?? 1) * drop / distance
    ok(down <= operation.plungeFeed * (1 + 1e-9), `${label}: a ${kind} goes down at ${down}`)
  }
}

const withoutFeeds = (moves: ToolpathMove[]) => moves.map((move) => ({ ...move, feedScale: undefined }))

// Edge routes: both sides, both tab shapes, every entry, and the finish pass.
for (const kind of ['edge_route_outside', 'edge_route_inside'] as const) {
  const variants: Array<[string, Partial<Operation>]> = [
    ['plunge', {}],
    ['helix', { entryStrategy: 'helix' }],
    ['ramp', { entryStrategy: 'ramp' }],
    ['continuous ramp', { entryStrategy: 'continuous_ramp' }],
    ['plunge, staying down', { movesBetweenCuts: 'stay_down' }],
    ['finish', { pass: 'finish' }],
  ]
  for (const [name, change] of variants) {
    const operation: Operation = { ...route, kind, ...change }
    const bare = descents(posted(sheet(kind, null), operation))
    for (const shape of SHAPES) {
      const label = `${kind}, ${name}, ${shape} tab`
      const project = sheet(kind, shape)
      const toolpath = generate(project, operation)
      assertHeld(toolpath.moves, operation, label)
      const found = descents(posted(project, operation, toolpath))
      ok(found.length > bare.length, `${label}: the tabs must add descents`)
      deepStrictEqual(tooFast(found, operation, MM), [], `${label}: nothing goes down faster than the plunge feed`)
      if (shape === 'rect') {
        const steps = found.filter(({ vertical, end }) => vertical && end.endsWith(',-12'))
        ok(steps.length >= 2, `${label}: both tabs are stepped off at full depth`)
        ok(steps.every(({ feed }) => feed === PLUNGE), `${label}: a straight step down posts exactly F${PLUNGE}`)
      }
    }
  }
}
console.log('Edge routes step down off tabs at the plunge feed: PASSED')

// Only feeds move. With the plunge feed equal to the cut feed there is nothing
// to slow, so that run is the same path as it was before the limit existed.
for (const kind of ['edge_route_outside', 'edge_route_inside'] as const) {
  for (const shape of SHAPES) {
    const project = sheet(kind, shape)
    const limited = generate(project, { ...route, kind })
    const unlimited = generate(project, { ...route, kind, plungeFeed: FEED })
    ok(limited.moves.some(({ feedScale }) => feedScale !== undefined), `${kind} ${shape}: the limit applies`)
    ok(unlimited.moves.every(({ feedScale }) => feedScale === undefined), `${kind} ${shape}: nothing to slow`)
    deepStrictEqual(withoutFeeds(limited.moves), withoutFeeds(unlimited.moves), `${kind} ${shape}: same moves and kinds`)
    ok(limited.moves.every(({ from, to, feedScale }) => feedScale === undefined || to.z < from.z), `${kind} ${shape}: only descents slow`)
  }
}
console.log('Only feeds change, never positions or move kinds: PASSED')

// Waterline has sloped cuts of its own that go down faster than the plunge feed
// without any tab. Those stay as they are; the tab must not add to them.
{
  const source = load('3d-imported-block-test3')
  const waterline = source.operations.find(({ kind, pocketPattern }) => kind === 'finish_surface' && pocketPattern === 'waterline')
  ok(waterline)
  const bare = { ...source, tabs: [] }
  const own = new Set(tooFast(descents(posted(bare, waterline)), waterline, INCH).map(({ end }) => end))
  for (const shape of SHAPES) {
    const project = { ...bare, tabs: [makeTab(-0.5, 0.6, 6, 0.5, 0.5, shape)] }
    const toolpath = generate(project, waterline)
    ok(toolpath.moves.some(({ feedScale }) => feedScale !== undefined), `waterline, ${shape} tab: the tab is stepped off`)
    const added: Descent[] = tooFast(descents(posted(project, waterline, toolpath)), waterline, INCH).filter(({ end }) => !own.has(end))
    deepStrictEqual(added, [], `waterline, ${shape} tab: the tab adds no fast descent`)
  }
}
console.log('Waterline steps down off tabs at the plunge feed: PASSED')

// 3D cleanup plans its own way round a tab, so the shared pass finds nothing to
// lift there. Check that program, then the pass on a path that ignores the tab.
{
  const source = load('model-in-pocket')
  const cleanup = source.operations.find(({ kind }) => kind === 'finish_surface_cleanup')
  ok(cleanup)
  const bare = { ...source, tabs: [] }
  const plain = generate(bare, cleanup)
  for (const shape of SHAPES) {
    const project = { ...bare, tabs: [makeTab(1.85, -1, 0.3, 5, 0.6, shape)] }
    const planned = generate(project, cleanup)
    ok(JSON.stringify(planned.moves) !== JSON.stringify(plain.moves), `cleanup, ${shape} tab: the tab changes the path`)
    deepStrictEqual(tooFast(descents(posted(project, cleanup, planned)), cleanup, INCH), [], `cleanup, ${shape} tab`)

    const lifted = applyTabsToEdgeRoute(project, cleanup, plain)
    ok(lifted.moves.length > plain.moves.length, `cleanup, ${shape} tab: the pass lifts the path`)
    assertHeld(lifted.moves, cleanup, `cleanup pass, ${shape} tab`)
    deepStrictEqual(tooFast(descents(posted(project, cleanup, lifted)), cleanup, INCH), [], `cleanup pass, ${shape} tab`)
  }
}
console.log('3D cleanup keeps to the plunge feed around tabs: PASSED')

// A cut that ends at the far edge of a tab hands its height to the move after
// it, which then goes down too: a lead-out here, left at the cut feed before.
{
  const project = { ...sheet('edge_route_outside', null), tabs: [makeTab(40, 40, 20, 20, 4, 'rect')] }
  const moves: ToolpathMove[] = [
    { kind: 'cut', from: { x: 0, y: 50, z: 0 }, to: { x: 63, y: 50, z: 0 } },
    { kind: 'lead_out', from: { x: 63, y: 50, z: 0 }, to: { x: 64, y: 50, z: 0 } },
  ]
  const out = applyTabsToEdgeRoute(project, route, { operationId: route.id, moves, warnings: [], bounds: null })
  const last = out.moves.at(-1)
  ok(last && last.kind === 'lead_out' && last.from.z === 4 && last.to.z === 0, 'the lead-out starts at the tab top')
  const down = FEED * (last.feedScale ?? 1) * 4 / Math.hypot(1, 4)
  ok(Math.abs(down - PLUNGE) < 1e-6, `the lead-out goes down at the plunge feed, got ${down}`)
}
console.log('Moves that start on a tab top come down at the plunge feed: PASSED')
