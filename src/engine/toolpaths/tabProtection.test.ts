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
 * Tabs keep their full height through every operation (issue #1557).
 *
 * One rule: inside a tab's footprint grown by the cutter radius, the tool tip
 * never goes below the tab top, whatever the tab's Z bottom. The part is a
 * rounded hull with curved sides, so waterline rings slope along it.
 *
 * Run with: npx tsx src/engine/toolpaths/tabProtection.test.ts
 */

import { deepStrictEqual, equal, ok } from 'node:assert/strict'
import { makeOperation } from '../../app/toolpathGeneration/testSupport'
import { editBands } from '../../store/helpers/bandEdits'
import { syncProjectSetups } from '../../store/helpers/setups'
import { projectWithFeatures, withBottomSetup } from '../../test/projectFixtures'
import { defaultTool, newProject, rectProfile, type Operation, type Project, type SketchFeature, type Tab } from '../../types/project'
import { serializeImportedMesh } from '../importedMesh'
import { suggestLayerTabs } from '../operations/layerTabs'
import { assessLayer } from '../simulation/layerSupport'
import { computeOperationToolpath } from './generateOperation'
import { layerPieces } from './layerProjection'
import { applyTabsToEdgeRoute } from './tabs'
import type { ToolpathMove } from './types'

const RADIUS = 1.5
const HEIGHT = 16
const [X0, X1, CY] = [15, 85, 30]
const halfWidth = (x: number) => 9 + 3 * Math.sin(((x - X0) / (X1 - X0)) * Math.PI)

/** Flat underside at Z 0, elliptical section, sides curved in plan. */
function hullMesh() {
  const rows = 24
  const around = 24
  const positions: number[] = []
  const index: number[] = []
  for (let i = 0; i <= rows; i += 1) {
    const x = X0 + ((X1 - X0) * i) / rows
    for (let k = 0; k <= around; k += 1) {
      const angle = (Math.PI * k) / around
      positions.push(x, CY + halfWidth(x) * Math.cos(angle), k === around ? 0 : HEIGHT * Math.sin(angle))
    }
  }
  const ring = around + 1
  for (let i = 0; i < rows; i += 1) {
    for (let k = 0; k < ring; k += 1) {
      const next = (k + 1) % ring
      const [a, b, c, d] = [i * ring + k, i * ring + next, (i + 1) * ring + next, (i + 1) * ring + k]
      index.push(a, d, c, a, c, b)
    }
  }
  for (let k = 1; k < around; k += 1) {
    index.push(0, k, k + 1, rows * ring, rows * ring + k + 1, rows * ring + k)
  }
  const wide = halfWidth((X0 + X1) / 2)
  return {
    positions: new Float32Array(positions),
    index: new Uint32Array(index),
    bounds: { minX: X0, maxX: X1, minY: CY - wide, maxY: CY + wide, minZ: 0, maxZ: HEIGHT },
  }
}

function row(id: string, operation: SketchFeature['operation'], profile: SketchFeature['sketch']['profile']): SketchFeature {
  return {
    id, name: id, kind: 'rect', folderId: null, operation,
    sketch: { profile, origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
    z_top: HEIGHT, z_bottom: 0, visible: true, locked: false,
  }
}

function hullProject(zBottom = 0, regions: SketchFeature[] = []): Project {
  const base = newProject('Hull', 'mm')
  const wide = halfWidth((X0 + X1) / 2)
  const hull = {
    ...row('hull', 'model', rectProfile(X0, CY - wide, X1 - X0, 2 * wide)),
    kind: 'stl' as const,
    stl: { format: 'stl' as const, meshAssetId: 'hull-mesh', scale: 1, axisSwap: 'none' as const },
    z_bottom: zBottom, z_top: zBottom + HEIGHT,
  }
  return projectWithFeatures({
    ...base,
    stock: { ...base.stock, profile: rectProfile(0, 0, 100, 60), thickness: HEIGHT },
    tools: [{ ...defaultTool('mm', 1), id: 't1', type: 'flat_endmill', diameter: 2 * RADIUS, units: 'mm' }],
    modelAssets: { 'hull-mesh': serializeImportedMesh(hullMesh(), 'stl') },
  }, [hull, ...regions])
}

/** A tab across the curved side at `x`; the walls lean, so it is on the outline at Z 0. */
function sideTab(id: string, x: number, zBottom: number, zTop: number, changes: Partial<Tab> = {}): Tab {
  return { id, name: id, x: x - 2, y: CY + halfWidth(x) - 2, w: 4, h: 6, z_bottom: zBottom, z_top: zTop, visible: true, shape: 'rect', ...changes }
}

function op(kind: Operation['kind'], changes: Partial<Operation> = {}): Operation {
  return { ...makeOperation('hull'), kind, stepdown: 3, stepover: 0.3, entryStrategy: 'plunge', ...changes }
}
const outline = op('edge_route_outside')
const waterline = op('finish_surface', { pass: 'finish', pocketPattern: 'waterline', stepdown: 1.5, waterlineAdaptiveRefinement: false })
const rough = op('rough_surface')

/** Lowest tool position over the tab's footprint grown by the cutter radius. */
function lowestOver(moves: ToolpathMove[], tab: Tab, radius = RADIUS): number {
  let low = Number.POSITIVE_INFINITY
  for (const { kind, from, to } of moves) {
    if (kind === 'rapid') continue
    const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / 0.05))
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps
      const x = from.x + (to.x - from.x) * t
      const y = from.y + (to.y - from.y) * t
      const dx = Math.max(tab.x - x, 0, x - tab.x - tab.w)
      const dy = Math.max(tab.y - y, 0, y - tab.y - tab.h)
      if (Math.hypot(dx, dy) < radius - 0.05) low = Math.min(low, from.z + (to.z - from.z) * t)
    }
  }
  return low
}

function moves(project: Project, operation: Operation): ToolpathMove[] {
  const result = computeOperationToolpath(project, operation)?.result
  ok(result?.moves.length, `${operation.kind}: ${JSON.stringify(result?.warnings)}`)
  return result.moves
}

let failures = 0
function test(name: string, fn: () => void): void {
  try {
    fn()
    console.log(`   ✓ ${name}`)
  } catch (error: unknown) {
    failures += 1
    console.log(`   ✗ ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const sloped = (list: ToolpathMove[]) => list.filter((m) => m.kind === 'cut' && Math.abs(m.from.z - m.to.z) > 1e-9
  && Math.hypot(m.from.x - m.to.x, m.from.y - m.to.y) > 1e-9)

for (const shape of ['rect', 'smooth'] as const) {
  test(`an outline a hair below a ${shape} tab's bottom is still lifted`, () => {
    const held = sideTab('a', 40, 0, 2, { shape })
    const onTable = moves({ ...hullProject(0), tabs: [held] }, outline)
    const below = moves({ ...hullProject(-1.49e-8), tabs: [held] }, outline)
    const peak = (list: ToolpathMove[]) => list.filter((m) => m.kind === 'cut' && Math.abs(m.to.z - 2) < 1e-6).length
    ok(peak(onTable) > 0)
    equal(peak(below), peak(onTable))
    if (shape === 'rect') ok(lowestOver(below, held) >= 2 - 1e-6)
  })
}

test('waterline keeps tabs on a curved wall at full height', () => {
  const tabs = [sideTab('a', 30, 0, 2), sideTab('b', 65, 0, 2)]
  ok(sloped(moves(hullProject(), waterline)).length > 0, 'the fixture must emit sloped cuts')
  const cut = moves({ ...hullProject(), tabs }, waterline)
  for (const tab of tabs) ok(lowestOver(cut, tab) >= 2 - 1e-6, `${tab.id} cut to ${lowestOver(cut, tab)}`)
  ok(cut.some((m) => m.kind === 'cut' && m.to.z < 1), 'the rest of the wall is still finished')
})

for (const operation of [outline, waterline, rough]) {
  test(`${operation.kind} does not cut a raised tab from beneath`, () => {
    const tab = sideTab('a', 50, 4, 7)
    const cut = moves({ ...hullProject(), tabs: [tab] }, operation)
    ok(lowestOver(cut, tab) >= 7 - 1e-6, `cut to ${lowestOver(cut, tab)}`)
  })
}

test('a tab that lies wholly above the stock changes nothing', () => {
  const tab = sideTab('a', 50, HEIGHT, HEIGHT + 3)
  for (const operation of [outline, waterline, rough]) {
    deepStrictEqual(moves({ ...hullProject(), tabs: [tab] }, operation), moves(hullProject(), operation))
  }
})

// ── Sloped cuts, driven directly ──

function lift(path: ToolpathMove[], tabs: Array<[number, number, number]>): ToolpathMove[] {
  const project = { ...hullProject(), tabs: tabs.map(([x, w, top], i) => (
    { id: `t${i}`, name: `t${i}`, x, y: -2, w, h: 4, z_bottom: 0, z_top: top, visible: true })) }
  const bare = { ...waterline, toolRef: null }
  return applyTabsToEdgeRoute(project, bare, { operationId: 'hull', warnings: [], bounds: null, moves: path }).moves
}
const line = (z0: number, z1: number): ToolpathMove => ({ kind: 'cut', from: { x: 0, y: 0, z: z0 }, to: { x: 10, y: 0, z: z1 } })
const trace = (path: ToolpathMove[]) => path.map((m) => [m.kind, +m.from.x.toFixed(6), +m.from.z.toFixed(6), +m.to.x.toFixed(6), +m.to.z.toFixed(6)])

test('a sloped cut steps over a tab and returns to its own line', () => {
  deepStrictEqual(trace(lift([line(0, 1)], [[4, 2, 3]])), [
    ['cut', 0, 0, 4, 0.4], ['lead_out', 4, 0.4, 4, 3], ['cut', 4, 3, 6, 3], ['lead_in', 6, 3, 6, 0.6], ['cut', 6, 0.6, 10, 1],
  ])
})
test('a sloped cut through the tab top is raised only below it', () => {
  deepStrictEqual(trace(lift([line(10, 0)], [[4, 4, 4]])), [
    ['cut', 0, 10, 4, 6], ['cut', 4, 6, 6, 4], ['cut', 6, 4, 8, 4], ['lead_in', 8, 4, 8, 2], ['cut', 8, 2, 10, 0],
  ])
})
test('overlapping tabs use the higher top', () => {
  deepStrictEqual(trace(lift([line(0, 1)], [[2, 4, 3], [4, 4, 5]])).filter(([kind]) => kind === 'cut'), [
    ['cut', 0, 0, 2, 0.2], ['cut', 2, 3, 4, 3], ['cut', 4, 5, 6, 5], ['cut', 6, 5, 8, 5], ['cut', 8, 0.8, 10, 1],
  ])
})
test('a cut that starts and ends inside a tab stays on top, and the next one drops back', () => {
  const next: ToolpathMove = { kind: 'cut', from: { x: 10, y: 0, z: 1 }, to: { x: 20, y: 0, z: 2 } }
  deepStrictEqual(trace(lift([line(0, 1), next], [[-1, 11, 3]])), [
    ['lead_out', 0, 0, 0, 3], ['cut', 0, 3, 10, 3], ['lead_in', 10, 3, 10, 1], ['cut', 10, 1, 20, 2],
  ])
})
test('a sloped cut above the tab is untouched', () => {
  const path = [line(3, 5)]
  deepStrictEqual(lift(path, [[4, 2, 3]]), path)
})
test('the stock angle is interpolated at each split', () => {
  const turning = line(0, 1)
  turning.from.a = 0
  turning.to.a = 100
  const cut = lift([turning], [[4, 2, 3]])
  ok(cut.length > 1)
  for (const { from, to } of cut) for (const p of [from, to]) ok(Math.abs(p.a! - p.x * 10) < 1e-6)
})
test('stepping down from the tab top does not plunge into the tab', () => {
  const at = (z: number, x = 5) => ({ x, y: 0, z })
  const path: ToolpathMove[] = [
    { kind: 'cut', from: at(2, 0), to: at(2) },
    { kind: 'plunge', from: at(2), to: at(1) },
    { kind: 'cut', from: at(1), to: at(1, 10) },
  ]
  ok(lift(path, [[4, 2, 3]]).every((m) => Math.min(m.from.z, m.to.z) >= 3 - 1e-9 || m.from.x <= 4 || m.from.x >= 6))
})

// ── Regions are masks, not parts ──

test('automatic tabs hold a part whose rough pass is limited by a region', () => {
  // The region reaches past the tabs, so counting it as a part hid them.
  const region = row('mask', 'region', rectProfile(5, 5, 90, 50))
  const limited = { ...rough, id: 'rough', target: { source: 'features' as const, featureIds: ['hull', 'mask'] } }
  const split = editBands(hullProject(0, [region]), { action: 'split', splits: [8] })!
  const lower = split.setups.find((s) => (s.band ?? 0) === 0 && !s.orientation.angleDeg)!
  const operations = [limited, outline].map((o) => ({ ...o, setupId: lower.id }))
  const project = syncProjectSetups({ ...split, operations })
  equal(layerPieces(project, operations).length, 1)
  const tabs = suggestLayerTabs(project, operations[1])
  ok(tabs.length >= 2)
  const held = { ...project, tabs, bands: { ...project.bands!, layerTabs: [tabs, []] } }
  const support = assessLayer(held, 0, operations.map((operation) => ({
    operation, toolpath: computeOperationToolpath(held, operation)!.result,
  })))!
  equal(support.pieces.length, 1)
  equal(support.released.size, 0)
  equal(support.liveTabs.size, tabs.length)
})

// ── Layered stock: each blank has its own tabs, table and height ──

const layered = editBands(withBottomSetup(hullProject()), { action: 'split', splits: [8] })!
for (const setup of layered.setups) {
  const band = setup.band ?? 0
  const flipped = setup.orientation.angleDeg === 180
  const place = `layer ${band + 1} from ${flipped ? 'below' : 'above'}`
  const floor = band * 8
  // Assembly heights, as saved: the operations are generated in the blank's own
  // frame. From below, the tab top the cutter meets is the tab's lower face.
  const tabFor = (low: number, high: number): Tab => sideTab('own', 50, floor + low, floor + high, band ? { y: CY + halfWidth(50) - 4 } : {})
  const withTabs = (own: Tab[], other: Tab[]): Project => {
    const layerTabs = [other, other]
    layerTabs[band] = own
    return { ...layered, tabs: own, bands: { ...layered.bands!, layerTabs } }
  }
  const facing = (path: ToolpathMove[]): ToolpathMove[] => (flipped
    ? path.map((m) => ({ ...m, from: { ...m.from, z: -m.from.z }, to: { ...m.to, z: -m.to.z } })) : path)

  // Waterline from below refuses this upper layer even without tabs: the split
  // runs through the hull there and its links cross it. Not a tab matter.
  const bases = band && flipped ? [outline, rough] : [outline, waterline, rough]
  for (const base of bases) {
    const operation = { ...base, setupId: setup.id }
    for (const [kind, tab] of [['table', tabFor(0, 2)], ['raised', tabFor(3, 5)]] as const) {
      test(`${place}: ${operation.kind} keeps a ${kind} tab`, () => {
        const cut = facing(moves(withTabs([tab], []), operation))
        const top = flipped ? -tab.z_bottom : tab.z_top
        ok(lowestOver(cut, tab) >= top - 1e-6, `cut to ${lowestOver(cut, tab)}, top ${top}`)
      })
    }
    test(`${place}: ${operation.kind} ignores the other layer's tabs`, () => {
      deepStrictEqual(moves(withTabs([], [{ ...tabFor(0, 2), id: 'other' }]), operation), moves(withTabs([], []), operation))
    })
  }
}

if (failures > 0) throw new Error(`${failures} tab protection test(s) failed`)
