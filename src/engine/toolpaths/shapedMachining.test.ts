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

import { deepStrictEqual, equal, ok } from 'node:assert/strict'
import { internalReplayItem, exportedReplayItem } from '../../app/verify/verifyRun'
import { captureCacheInputs, cacheInputsValid } from '../../app/toolpathGeneration/cacheInputs'
import { verifyAgainstModel } from '../simulation/modelDeviation'
import { exportHasError, createExportToken, prepareExport } from '../../app/toolpathGeneration/exportPreparation'
import { makeCountingService, makeOperation } from '../../app/toolpathGeneration/testSupport'
import { editBands } from '../../store/helpers/bandEdits'
import { syncProjectSetups } from '../../store/helpers/setups'
import { projectWithFeatures, withBottomSetup } from '../../test/projectFixtures'
import { circleProfile, defaultTool, newProject, polygonProfile, rectProfile } from '../../types/project'
import type { Operation, Project, SketchFeature, Tool } from '../../types/project'
import { convertProjectUnits } from '../../utils/units'
import { BUNDLED_DEFINITIONS } from '../gcode/definitions'
import { exportOperationMotion } from '../gcode/exportedMotion'
import { suggestLayerTabs } from '../operations/layerTabs'
import { assessLayer } from '../simulation/layerSupport'
import { columnAt, drillSurface, shapeFromProfiles } from '../shapedStock'
import { computeOperationToolpath } from './generateOperation'
import { preparationWarning } from './surfacePreparation'
import { warningSeverity } from './warningCodes'

const close = (a: number, b: number) => ok(Math.abs(a - b) < 1e-5, a + ' != ' + b)
const machine = (id: string) => BUNDLED_DEFINITIONS.find((d) => d.id === id)!
const mill = { ...defaultTool('mm', 1), diameter: 6 }
const drill: Tool = { ...mill, diameter: 4, type: 'drill' }
const vbit: Tool = { ...mill, type: 'v_bit', vBitAngle: 90, diameter: 10 }

function feature(id: string, top: number, x?: number, bottom = 0): SketchFeature {
  return {
    id,
    name: id,
    kind: x === undefined ? 'rect' : 'circle',
    folderId: null,
    sketch: {
      profile: x === undefined ? rectProfile(8, 10, 84, 40) : circleProfile(x, 30, 3),
      origin: { x: 0, y: 0 },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
    operation: x === undefined ? 'add' : 'subtract',
    z_top: top,
    z_bottom: bottom,
    visible: true,
    locked: false,
  }
}

function ramp(rows: SketchFeature[], tool: Tool = mill, low = 8): Project {
  const p = projectWithFeatures({ ...newProject('Ramp', 'mm'), tools: [tool] }, rows)
  const profile = rectProfile(0, 0, 100, 60)
  const side = polygonProfile([
    { x: 0, y: 20 - low },
    { x: 100, y: 0 },
    { x: 100, y: 20 },
    { x: 0, y: 20 },
  ])
  const blank = shapeFromProfiles(
    profile,
    side,
    { ...p.features[0], id: 'side' },
    { axis: 'x', reverse: false, offset: 0 },
  )
  ok(typeof blank !== 'string')
  return { ...p, origin: { ...p.origin, z: 0 }, stock: { ...p.stock, profile, ...blank } }
}

// Compatibility fixture for projects saved while the preview allowed both.
function legacyLayers(project: Project, height: number): Project {
  const flat = { ...project, stock: { ...project.stock, shaped: undefined } }
  const layers = editBands(flat, { action: 'split', splits: [height] })!
  return { ...layers, stock: project.stock, version: '3.7' }
}

function op(kind: Operation['kind'], changes: Partial<Operation> = {}): Operation {
  return { ...makeOperation('part'), kind, stepdown: 3, entryStrategy: 'plunge', ...changes }
}
function generate(p: Project, operation: Operation) {
  const project = syncProjectSetups({ ...p, operations: [operation] })
  const path = computeOperationToolpath(project, project.operations[0])!.result
  ok(path.moves.length, operation.kind + ' ' + JSON.stringify(path.warnings))
  return { project, operation: project.operations[0], toolpath: path }
}
const blank = ramp([feature('part', 7)])
const edge = op('edge_route_outside')
const route = generate(blank, edge)
const cut = route.toolpath.moves.find((m) => m.kind === 'cut')!
equal(cut.to.z, 4)
const note = route.toolpath.warnings.find((w) => w.code === 'surfacePreparation')
deepStrictEqual(note?.params, { z: 7, units: 'mm' })
equal(warningSeverity('surfacePreparation'), 'warning')
equal(warningSeverity('bandBlocked'), 'error')
for (const pass of ['rough', 'finish'] as const) {
  for (const pocketPattern of ['offset', 'parallel'] as const) {
    const clean = generate(
      { ...blank, tools: [{ ...mill, diameter: 4 }] },
      op('surface_clean', { pass, pocketPattern }),
    )
    const cuts = clean.toolpath.moves.filter((m) => m.kind === 'cut')
    const levels = [...new Set(cuts.map((m) => m.to.z))]
    deepStrictEqual(levels, [17, 14, 11, 8, 7])
    for (const m of cuts) {
      ok(m.to.x >= (m.to.z - 8) / 0.12 - 2.001, 'cut crossed air at ' + JSON.stringify(m))
    }
    ok(!clean.toolpath.warnings.some((w) => w.code === 'surfacePreparation'))
  }
}
// A sloping underside puts every physical tab above the final Z 0 pass.
// A cutter descending from above cannot run under any of those bridges.
for (const pass of ['rough', 'finish'] as const) {
  const part = feature('part', 7)
  const sloped = ramp([part], { ...mill, diameter: 2 })
  const section = sloped.stock.shaped!.section
  section.find((point) => point.x === 100 && point.y === 0)!.y = 0.062
  const { project, operation } = generate(sloped, { ...edge, pass })
  const tabs = suggestLayerTabs(project, operation)
  equal(tabs.length, 4, pass + ' route should retain all four raised tabs')
  for (const tab of tabs) {
    const centre = { x: tab.x + tab.w / 2, y: tab.y + tab.h / 2 }
    ok(tab.z_bottom > 0)
    close(tab.z_bottom, columnAt(project.stock, centre)!.low)
  }
  const held = { ...project, tabs }
  const path = computeOperationToolpath(held, operation)!.result
  ok(path.moves.some((m) => m.kind === 'cut' && m.to.z === 0))
  const support = assessLayer(held, 0, [{ operation, toolpath: path }])!
  equal(support.released.size, 0)
  equal(support.liveTabs.size, 4)
  deepStrictEqual(suggestLayerTabs(held, operation), [])
}
// The same physical bridges must also survive an overcut from the reverse
// face of a separate blank. Replay reads the original assembly coordinates.
{
  const part = { ...feature('part', 20), authoringFace: 'bottom' as const }
  const p = withBottomSetup(ramp([part], { ...mill, diameter: 2 }))
  p.meta.maxSpoilboardCutDepth = 0.2
  const split = legacyLayers(p, 8)
  const setup = split.setups.find((s) => s.band === 0 && s.orientation.angleDeg === 180)!
  const { project, operation } = generate(split, { ...edge, setupId: setup.id, verticalOvercut: 0.1 })
  const tabs = suggestLayerTabs(project, operation)
  equal(tabs.length, 4)
  const held = { ...project, tabs, bands: { ...project.bands!, layerTabs: [tabs, []] } }
  const path = computeOperationToolpath(held, operation)!.result
  ok(path.moves.some((m) => m.kind === 'cut' && Math.abs(m.to.z - 8.1) < 1e-6))
  equal(assessLayer(held, 0, [{ operation, toolpath: path }])!.liveTabs.size, 4)
}
// A narrow high ledge between centre and rim must be included even
// though both of those sample positions see only low material.
const ridge = {
  ...blank.stock,
  shaped: {
    ...blank.stock.shaped!,
    section: [
      [0, 8],
      [50.3, 8],
      [50.3, 20],
      [50.4, 20],
      [50.4, 8],
      [100, 8],
      [100, 0],
      [0, 0],
    ].map(([x, y]) => ({ x, y })),
  },
}
deepStrictEqual(drillSurface(ridge, { x: 50, y: 30 }, 2), { high: 20, low: 8 })
const separated = {
  ...blank.stock,
  shaped: {
    ...blank.stock.shaped!,
    section: [
      [0, 20],
      [30, 20],
      [30, 6],
      [60, 6],
      [60, 20],
      [100, 20],
      [100, 0],
      [0, 0],
    ].map(([x, y]) => ({ x, y })),
  },
}
const lobes = generate({ ...blank, stock: separated }, op('surface_clean'))
const lobeCuts = lobes.toolpath.moves.filter((m) => m.kind === 'cut')
ok(lobeCuts.some((m) => m.to.x < 30) && lobeCuts.some((m) => m.to.x > 60))
ok(lobeCuts.every((m) => Math.max(m.from.x, m.to.x) <= 33.001 || Math.min(m.from.x, m.to.x) >= 56.999))
const face = op('surface_clean', { id: 'face' })
const options = { emitCoolant: false, emitToolChanges: true, programName: 'Ramp', captureMotionTrace: false }
for (const operations of [[face, edge], [edge, face], [{ ...face, enabled: false }, edge], [edge]]) {
  const project = syncProjectSetups({ ...blank, operations })
  const context = { project, documentKey: 1 }
  const service = makeCountingService(
    context,
    (id) =>
      computeOperationToolpath(
        project,
        project.operations.find((o) => o.id === id)!,
      )!.result,
  ).service
  for (const id of ['grbl', 'shopbot']) {
    const definition = machine(id)
    const token = createExportToken(
      1,
      context,
      operations.filter((o) => o.enabled).map((o) => o.id),
      definition,
      options,
    )
    const result = await prepareExport(service, context, token, definition, options)
    ok(result.status === 'ready')
    ok(!exportHasError(result.programs))
    const { warnings, gcode } = result.programs[0].result
    equal(warnings.filter((w) => w.code === 'surfacePreparation').length, 1)
    equal(gcode.split('Surface preparation required').length, 2)
    ok(gcode.includes('Z 7 mm'))
  }
}
const inch = convertProjectUnits(route.project, 'inch')
const converted = computeOperationToolpath(inch, inch.operations[0])!.result
const inchNote = converted.warnings.find((w) => w.code === 'surfacePreparation')
equal(inchNote?.params?.units, 'in')
close(Number(inchNote?.params?.z), 7 / 25.4)

for (const kind of [
  'edge_route_inside',
  'edge_route_outside',
  'pocket',
  'v_carve',
  'v_carve_medial',
  'follow_line',
  'drilling',
] as const) {
  const operation = op(kind, kind === 'drilling' ? { drillType: 'countersink', countersinkDiameter: 8 } : {})
  const cutter = kind.startsWith('v_') || kind === 'drilling' ? vbit : mill
  for (const top of [7, 20]) {
    const target = feature('part', top, kind === 'drilling' ? 30 : undefined)
    if (kind === 'pocket' || kind.startsWith('v_') || kind === 'edge_route_inside') target.operation = 'subtract'
    const row = generate(ramp([target], cutter), operation)
    equal(
      row.toolpath.warnings.some((w) => w.code === 'surfacePreparation'),
      top === 7,
      kind,
    )
    if (kind === 'drilling') close(Math.min(...row.toolpath.moves.map((m) => m.to.z)), top - 4)
    const posted = exportOperationMotion({ ...row, definition: machine('grbl') })
    equal(posted.program.includes('Surface preparation required'), top === 7, kind)
  }
}

// A 4 mm facing tool cannot establish clearance for a 6 mm cutter.
// The lead crosses a raised strip even when both cut endpoints are clear.
const partlyClear = ramp([feature('part', 14)])
const at = (x: number) => ({ x, y: 25, z: 10 })
const swept = (x: number) => ({ ...route.toolpath, moves: [{ kind: 'lead_in' as const, from: at(10), to: at(x) }] })
equal(preparationWarning(partlyClear, edge, swept(47.5), 2), null)
equal(preparationWarning(partlyClear, edge, swept(47.5), 3)?.code, 'surfacePreparation')

const holes = ramp([feature('low', 20, 10, 2), feature('high', 20, 90, 2), feature('air', 20, 110, 2)], drill)
const target = { source: 'features' as const, featureIds: ['low', 'high', 'air'] }
for (const drillType of ['simple', 'dwell', 'peck', 'chip_breaking'] as const) {
  const row = generate(holes, op('drilling', { drillType, target, retractHeight: 1, peckDepth: 3, dwellTime: 0.25 }))
  const { drillCycles, warnings, moves } = row.toolpath
  equal(drillCycles?.length, 2)
  equal(warnings.filter((w) => w.code === 'drillSlopedEntry').length, 2)
  equal(warnings.filter((w) => w.code === 'drillNoMaterial').length, 1)
  for (const cycle of drillCycles!) {
    close(cycle.retractZ, 9 + (cycle.x + 2) * 0.12)
    equal(cycle.bottomZ, 2)
    ok(cycle.clearZ > 20)
    const plunges = moves.filter((m) => m.kind === 'plunge' && m.to.x === cycle.x)
    close(plunges.at(-1)!.to.z, 2)
    if (drillType === 'peck' || drillType === 'chip_breaking') {
      close(plunges[0].to.z, cycle.retractZ - 3)
      close(plunges[1].from.z, plunges[0].to.z + 0.254)
    }
  }
  const posted = ['grbl', 'linuxcnc'].map((id) => exportOperationMotion({ ...row, definition: machine(id) }))
  for (const result of posted) {
    equal(result.status, 'verified', JSON.stringify(result.reasons))
    ok(result.moves.every((m) => m.from.x === m.to.x || m.to.z >= 20))
  }
  const depths = posted.map((result) =>
    result.moves.filter((m) => m.kind !== 'rapid').map((m) => Number(m.to.z.toFixed(3))),
  )
  deepStrictEqual(depths[0], depths[1])
  ok(/G(81|82|83|73)\b/.test(posted[1].program))
  if (drillType === 'dwell') ok(posted[0].program.includes('G4 P0.25'))
}
const helix = generate(
  { ...holes, tools: [{ ...mill, diameter: 4 }] },
  op('drilling', { target, drillType: 'helical', retractHeight: 1 }),
)
close(helix.toolpath.moves.find((m) => m.kind === 'lead_in')!.from.z, 9 + 13 * 0.12)
equal(drillSurface(blank.stock, { x: -5, y: 20 }, 2), null)
close(drillSurface(blank.stock, { x: 99, y: 20 }, 3)!.high, 20)

for (const axis of ['x', 'y'] as const) {
  const source = withBottomSetup(ramp([feature('body', 20), feature('part', 17, 80, 12)], drill), { axis })
  const layers = legacyLayers(source, 10)
  for (const p of [source, layers]) {
    for (const setup of p.setups.filter((s) => !p.bands || s.band === 1)) {
      const project = {
        ...p,
        features: p.features.map((f) => ({
          ...f,
          authoringFace: setup.orientation.angleDeg ? ('bottom' as const) : ('top' as const),
        })),
      }
      const row = generate(
        project,
        op('drilling', { setupId: setup.id, drillType: 'peck', peckDepth: 2, retractHeight: 1 }),
      )
      const item = internalReplayItem(row.project, row.operation, row.toolpath)!
      const posted = exportOperationMotion({ ...row, definition: machine('linuxcnc') })
      const grids = await Promise.all(
        [item, exportedReplayItem(item, posted)].map(async (replay) => {
          const result = await verifyAgainstModel({ project: row.project, setup, items: [replay], detailCells: 128 })
          ok(result.status === 'verified', JSON.stringify(result.status === 'unverified' && result.reason))
          return result.grid.topZ
        }),
      )
      deepStrictEqual(grids[0], grids[1])
      const cycle = row.toolpath.drillCycles![0]
      close(cycle.bottomZ, setup.orientation.angleDeg ? 17 : 12)
      for (const id of ['grbl', 'linuxcnc']) {
        const result = exportOperationMotion({ ...row, definition: machine(id) })
        equal(result.status, 'verified', JSON.stringify(result.reasons))
        close(result.moves.filter((m) => m.kind !== 'rapid').at(-1)!.to.z, cycle.bottomZ)
      }
    }
  }
}

// A G98 cycle cannot express a detour over the clamp between two holes.
// The explicit path must keep the lift inserted by the clamp pass.
const clamp = {
  id: 'cl',
  name: 'Bridge',
  type: 'step_clamp' as const,
  x: 45,
  y: 26,
  w: 10,
  h: 8,
  height: 30,
  visible: true,
}
const clamped = generate({ ...holes, clamps: [clamp] }, op('drilling', { target }))
ok(clamped.toolpath.moves.some((m) => m.from.x !== m.to.x && m.to.z >= 30))
const lifted = exportOperationMotion({ ...clamped, definition: machine('linuxcnc') })
ok(!lifted.program.includes('G81'))
ok(lifted.moves.some((m) => m.from.x !== m.to.x && m.to.z >= 30))
const covered = generate({ ...holes, clamps: [{ ...clamp, x: 6 }] }, op('drilling', { target }))
equal(covered.toolpath.drillCycles?.length, 1)
ok(covered.toolpath.warnings.some((w) => w.code === 'drillSkippedUnderClamp'))

// Changing only the work datum changes the warning, never the programmed cut.
const stamp = captureCacheInputs(route.project, route.operation)
const shifted = { ...route.project, origin: { ...route.project.origin, z: 20 } }
ok(!cacheInputsValid(stamp, route.operation, shifted))
const shiftedPath = generate(shifted, route.operation).toolpath
deepStrictEqual(shiftedPath.moves, route.toolpath.moves)
equal(shiftedPath.warnings.find((w) => w.code === 'surfacePreparation')?.params?.z, -13)
const changed = ramp([feature('part', 7)], mill, 4)
ok(!cacheInputsValid(stamp, route.operation, { ...route.project, stock: changed.stock }))
const multiple = ramp([feature('part', 7), feature('other', 10)])
equal(
  preparationWarning(
    multiple,
    { ...edge, target: { source: 'features', featureIds: ['part', 'other'] } },
    route.toolpath,
  )?.code,
  'surfacePreparationMultiple',
)
const blocked = exportOperationMotion({
  ...route,
  operation: { ...route.operation, verticalOvercut: -1 },
  definition: machine('grbl'),
})
ok(blocked.postWarnings.some((w) => warningSeverity(w.code) === 'error'))

// Inspect a separate upper blank on both turning axes, with both datums.
// A path from an old preview without warnings must still get a posted note.
for (const axis of ['x', 'y'] as const) {
  const p = legacyLayers(withBottomSetup(ramp([feature('part', 17, undefined, 12)]), { axis }), 10)
  for (const setup of p.setups.filter((s) => s.band === 1)) {
    const reverse = setup.orientation.angleDeg === 180
    for (const datum of ['surface', 'table'] as const) {
      const project = {
        ...p,
        bands: { ...p.bands!, datum },
        features: p.features.map((f) => ({ ...f, authoringFace: reverse ? ('bottom' as const) : ('top' as const) })),
      }
      const row = generate(project, { ...edge, setupId: setup.id })
      const z = (reverse ? 8 : 7) - (datum === 'table' ? 0 : 10)
      equal(row.toolpath.warnings.find((w) => w.code === 'surfacePreparation')?.params?.z, z)
      const posted = exportOperationMotion({
        ...row,
        toolpath: { ...row.toolpath, warnings: [] },
        definition: machine('grbl'),
      })
      ok(posted.program.includes('Z ' + z + ' mm'))
      const clean = generate(project, op('surface_clean', { setupId: setup.id }))
      ok(clean.toolpath.moves.some((m) => m.kind === 'cut' && m.to.z === (reverse ? 12 : 17)))
    }
  }
}
console.log('Shaped milling, preparation warnings and drill cycles passed')
