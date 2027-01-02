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
 * Tests for operation booklet report and PDF generation.
 *
 * Run with: npx tsx src/engine/operationBooklet/operationBooklet.test.ts
 */

import { readFile } from 'node:fs/promises'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { resetI18nStoreForTests, setActiveLocale, translate } from '../../i18n/store'
import { defaultTool, newProject, rectProfile, roundStock } from '../../types/project'
import type { Operation, Project, SketchFeature } from '../../types/project'
import { replaceProjectFeatures, withBottomSetup } from '../../test/projectFixtures'
import { syncProjectSetups } from '../../store/helpers/setups'
import { BUNDLED_DEFINITIONS } from '../gcode/definitions'
import { normalizeToolForProject } from '../toolpaths/geometry'
import type { ToolpathResult } from '../toolpaths/types'
import { createOperationBookletPdf, shouldStackRowLabel } from './pdf'
import { buildOperationBookletReport } from './report'

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function expectedLocalTimestamp(date: Date): string {
  const timezoneOffsetMinutes = -date.getTimezoneOffset()
  const offsetSign = timezoneOffsetMinutes >= 0 ? '+' : '-'
  const absOffsetMinutes = Math.abs(timezoneOffsetMinutes)
  const offsetHours = Math.floor(absOffsetMinutes / 60)
  const offsetMinutes = absOffsetMinutes % 60
  return [
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`,
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}`,
    `UTC${offsetSign}${pad2(offsetHours)}:${pad2(offsetMinutes)}`,
  ].join(' ')
}

function fixture(): { project: Project; operation: Operation; toolpath: ToolpathResult } {
  const project = newProject('Booklet Test', 'mm')
  project.origin = { name: 'Work Zero', x: 2, y: 4, z: 6, visible: true }
  project.tools = [{ ...defaultTool('mm', 1), id: 't1', name: 'Test End Mill' }]
  const feature: SketchFeature = {
    id: 'f-pocket',
    name: 'Pocket Region',
    kind: 'rect',
    folderId: null,
    sketch: {
      profile: rectProfile(5, 5, 20, 16),
      origin: { x: 0, y: 0 },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
    operation: 'subtract',
    z_top: project.stock.thickness,
    z_bottom: 0,
    visible: true,
    locked: false,
  }
  replaceProjectFeatures(project, [feature])
  const operation: Operation = {
    id: 'op1',
    name: 'Rough pocket',
    description: 'Clear pocket before finish pass',
    kind: 'pocket',
    pass: 'rough',
    enabled: true,
    showToolpath: true,
    debugToolpath: false,
    target: { source: 'features', featureIds: [feature.id] },
    toolRef: project.tools[0].id,
    stepdown: 1,
    stepover: 0.4,
    feed: 800,
    plungeFeed: 220,
    rpm: 14000,
    pocketPattern: 'offset',
    pocketAngle: 0,
    roundOutsideCorners: false,
    stockToLeaveRadial: 0.2,
    stockToLeaveAxial: 0,
    finishWalls: true,
    finishFloor: true,
    carveDepth: 1,
    maxCarveDepth: 1,
    cutDirection: 'climb',
    machiningOrder: 'feature_first',
  }
  const toolpath: ToolpathResult = {
    operationId: operation.id,
    warnings: [{ code: 'debug' as const, params: { text: 'Test warning' } }],
    bounds: { minX: 5, minY: 5, minZ: 0, maxX: 25, maxY: 21, maxZ: 5 },
    moves: [
      { kind: 'rapid', from: { x: 0, y: 0, z: 5 }, to: { x: 5, y: 5, z: 5 } },
      { kind: 'plunge', from: { x: 5, y: 5, z: 5 }, to: { x: 5, y: 5, z: 0 } },
      { kind: 'cut', from: { x: 5, y: 5, z: 0 }, to: { x: 25.1234, y: 5, z: 0 } },
    ],
  }
  return { project, operation, toolpath }
}

function testReportTimeIncludesRapidsWhenTheMachineStatesSpeeds(): void {
  console.log('Testing the time row includes rapids only when the machine states both speeds...')
  const { project, operation, toolpath } = fixture()
  type Speeds = { rapidSpeedXY?: number, rapidSpeedZ?: number }
  const statsWith = (speeds: Speeds, path = toolpath) => {
    const grbl = structuredClone(BUNDLED_DEFINITIONS.find((definition) => definition.id === 'grbl')!)
    const machine = { ...grbl, motion: { ...grbl.motion, ...speeds } }
    return buildOperationBookletReport({
      project: { ...project, meta: { ...project.meta, machineDefinitions: [machine], selectedMachineId: machine.id } },
      operation,
      tool: normalizeToolForProject(project.tools[0], project),
      toolpath: path,
    }).toolpathStats
  }
  const timeRows = (speeds: Speeds, path = toolpath) => statsWith(speeds, path)
    .filter((row) => row.label === translate('booklet.label.estimatedTime')
      || row.label === translate('booklet.label.estimatedFeedTime'))
  const rapidTravel = (speeds: Speeds) => statsWith(speeds)
    .find((row) => row.label === translate('booklet.label.rapidTravel'))?.value
  const feedOnly = [{
    label: translate('booklet.label.estimatedFeedTime'),
    value: translate('booklet.value.estimatedFeedTime', { duration: '2.9 s' }),
  }]
  const same = (actual: unknown, expected: unknown, message: string) =>
    assert(JSON.stringify(actual) === JSON.stringify(expected), `${message}: ${JSON.stringify(actual)}`)

  // The fixture's one rapid moves 5 mm in X and Y: 0.5 s at 600 mm/min.
  same(timeRows({ rapidSpeedXY: 600, rapidSpeedZ: 300 }), [{
    label: translate('booklet.label.estimatedTime'),
    value: translate('booklet.value.estimatedTime', { duration: '3.4 s', feed: '2.9 s', rapid: '0.5 s' }),
  }], 'both speeds stated')
  same(timeRows({}), feedOnly, 'no speed stated')
  same(timeRows({ rapidSpeedXY: 600 }), feedOnly, 'only one speed stated')
  same(rapidTravel({ rapidSpeedXY: 600, rapidSpeedZ: 300 }), '7.07 mm', 'stated speeds drop the unknown-speed note')
  same(rapidTravel({}), translate('booklet.value.rapidTravel', { distance: '7.07 mm' }), 'unstated speeds keep the note')

  // A rapid that turns the bar has no stated speed, so its time is unknown.
  const [rapid, ...rest] = toolpath.moves
  const turning = { ...toolpath, moves: [{ ...rapid, from: { ...rapid.from, a: 0 }, to: { ...rapid.to, a: 90 } }, ...rest] }
  same(timeRows({ rapidSpeedXY: 600, rapidSpeedZ: 300 }, turning), feedOnly, 'a rapid turns the bar')
}

function testReportContent(): void {
  console.log('Testing operation booklet report content...')
  const { project, operation, toolpath } = fixture()
  const generatedAt = new Date('2026-06-04T12:00:00Z')
  const report = buildOperationBookletReport({
    project,
    operation,
    tool: normalizeToolForProject(project.tools[0], project),
    toolpath,
    generatedAt,
  })

  assert(report.projectName === 'Booklet Test', 'project name should be included')
  assert(report.operationName === 'Rough pocket', 'operation name should be included')
  assert(report.operationDescription === 'Clear pocket before finish pass', 'description should be included')
  assert(report.generatedDate === expectedLocalTimestamp(generatedAt), 'generated date should use local time with offset')
  assert(report.stockSizeSummary === '100 mm x 80 mm x 20 mm', 'stock size should be included')
  assert(report.originZSummary === '6 mm', 'origin Z should be included')
  assert(report.targetSummary === 'Pocket Region', 'target summary should list target feature names')
  assert(report.targetFeatureNames.includes('Pocket Region'), 'target feature name should be included')
  assert(report.warnings.includes('Test warning'), 'toolpath warnings should be included')
  assert(report.settingRows.some((row) => row.label === translate('booklet.label.cutDirection') && row.value === translate('booklet.cutDirection.climb')), 'cut direction should be included')
  assert(report.settingRows.some((row) => row.label === translate('booklet.label.machiningOrder') && row.value === translate('booklet.machiningOrder.featureFirst')), 'machining order should be included')
  assert(!report.settingRows.some((row) => row.label === translate('booklet.label.roundOutsideCorners')), 'disabled round outside corners should not be included')
  assert(report.toolpathStats.some((row) => row.label === translate('booklet.label.moves') && row.value === '3'), 'toolpath move count should be included')
  assert(report.toolpathStats.some((row) => row.label === translate('booklet.label.estimatedFeedTime') && row.value === translate('booklet.value.estimatedFeedTime', { duration: '2.9 s' })), 'estimated feed time should be included')
  assert(report.toolpathStats.some((row) => row.label === translate('booklet.label.feedTravel') && row.value === translate('booklet.value.feedTravel', { distance: '25.12 mm' })), 'feed travel should be rounded to 2 decimals')
  assert(report.toolpathStats.some((row) => row.label === translate('booklet.label.rapidTravel') && row.value.includes('G0')), 'rapid travel should be included')
  assert(report.toolpathStats.some((row) => row.label === translate('booklet.label.topZ') && row.value === '5 mm'), 'top Z should be included')
  assert(report.toolpathStats.some((row) => row.label === translate('booklet.label.bottomZ') && row.value === '0 mm'), 'bottom Z should be included')
}

/**
 * The Z entry row (issue #708). It says how the cutter gets to depth, which is
 * what the operator hears and what the job does to the cutter, so it belongs on
 * the sheet read at the machine — and it is gated on the ENGINE's predicates,
 * so the sheet can never claim an entry the generator would not synthesize.
 */
function testReportIncludesTheEntryStrategyRow(): void {
  console.log('Testing operation booklet reports a ramped Z entry...')
  const { project, operation, toolpath } = fixture()
  const report = (extra: Partial<typeof operation>) => buildOperationBookletReport({
    project,
    operation: { ...operation, ...extra },
    tool: normalizeToolForProject(project.tools[0], project),
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })
  const entryRow = (rows: { label: string; value: string }[]) =>
    rows.find((row) => row.label === translate('booklet.label.entryStrategy'))

  // Edge routes are the kind #708 added, and a finish route is the case that
  // used to reach full depth in one plunge.
  const edgeHelix = report({ kind: 'edge_route_outside', pass: 'finish', entryStrategy: 'helix' })
  assert(
    entryRow(edgeHelix.settingRows)?.value === translate('booklet.entryStrategy.helix'),
    'a helical edge route prints its entry',
  )

  const pocketRamp = report({ kind: 'pocket', entryStrategy: 'ramp' })
  assert(
    entryRow(pocketRamp.settingRows)?.value === translate('booklet.entryStrategy.ramp'),
    'and so does a ramping pocket',
  )

  const continuous = report({ kind: 'edge_route_outside', pass: 'rough', entryStrategy: 'continuous_ramp' })
  assert(
    entryRow(continuous.settingRows)?.value === translate('booklet.entryStrategy.continuousRamp'),
    'and a continuous ramp (#1612)',
  )
  const continuousFinish = report({ kind: 'edge_route_outside', pass: 'finish', entryStrategy: 'continuous_ramp' })
  assert(
    entryRow(continuousFinish.settingRows)?.value === translate('booklet.entryStrategy.ramp'),
    'which a finish pass cuts, and prints, as Ramp',
  )

  // The legacy descent prints nothing, so a sheet for an operation that never
  // chose an entry is unchanged.
  assert(entryRow(report({ kind: 'pocket', entryStrategy: 'plunge' }).settingRows) === undefined,
    'an explicit plunge adds no row')
  assert(entryRow(report({ kind: 'pocket', entryStrategy: undefined }).settingRows) === undefined,
    'and neither does never having chosen')

  // A kind with no entry policy at all must not print one even with a stale
  // value stored on the operation.
  assert(entryRow(report({ kind: 'v_carve', entryStrategy: 'helix' }).settingRows) === undefined,
    'a kind that offers no entry strategy prints no row')
}

function testReportIncludesEnabledRoundOutsideCorners(): void {
  console.log('Testing operation booklet reports enabled round outside corners...')
  const { project, operation, toolpath } = fixture()
  const report = buildOperationBookletReport({
    project,
    operation: {
      ...operation,
      kind: 'edge_route_outside',
      roundOutsideCorners: true,
    },
    tool: normalizeToolForProject(project.tools[0], project),
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })

  assert(
    report.settingRows.some((row) => row.label === translate('booklet.label.roundOutsideCorners') && row.value === translate('booklet.value.enabled')),
    'enabled round outside corners should be reported for outside edge routes',
  )
}

function testReportIncludesEnabledRoundLinkCorners(): void {
  console.log('Testing operation booklet reports enabled round link corners...')
  const { project, operation, toolpath } = fixture()
  const report = buildOperationBookletReport({
    project,
    operation: {
      ...operation,
      kind: 'pocket',
      pocketPattern: 'offset',
      roundLinkCorners: true,
    },
    tool: normalizeToolForProject(project.tools[0], project),
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })

  assert(
    report.settingRows.some((row) => row.label === translate('booklet.label.roundLinkCorners') && row.value === translate('booklet.value.enabled')),
    'enabled round link corners should be reported for offset pockets',
  )
}

function testReportIncludesRoundLinkCornersForSeededCleanup(): void {
  console.log('Testing operation booklet reports round link corners for seeded cleanup...')
  const { project, operation, toolpath } = fixture()
  const report = buildOperationBookletReport({
    project,
    operation: {
      ...operation,
      kind: 'finish_surface_cleanup',
      pocketPattern: 'seeded_offset',
      roundLinkCorners: true,
    },
    tool: normalizeToolForProject(project.tools[0], project),
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })
  assert(
    report.settingRows.some((row) => row.label === translate('booklet.label.roundLinkCorners') && row.value === translate('booklet.value.enabled')),
    'seeded cleanup links its seed circles, so the sheet must say so',
  )

  // The cleanup floor rings are now linked (issue #621), so the same flag on
  // offset must reach the shop floor.
  const offsetReport = buildOperationBookletReport({
    project,
    operation: {
      ...operation,
      kind: 'finish_surface_cleanup',
      pocketPattern: 'offset',
      roundLinkCorners: true,
    },
    tool: normalizeToolForProject(project.tools[0], project),
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })
  assert(
    offsetReport.settingRows.some((row) => row.label === translate('booklet.label.roundLinkCorners') && row.value === translate('booklet.value.enabled')),
    'offset cleanup links its floor rings (issue #621), so the booklet must include the row',
  )
}

function testReportOmitsRoundLinkCornersWhenInapplicable(): void {
  console.log('Testing operation booklet omits round link corners when inapplicable...')
  const { project, operation, toolpath } = fixture()
  const parallelReport = buildOperationBookletReport({
    project,
    operation: {
      ...operation,
      kind: 'pocket',
      pocketPattern: 'parallel',
      roundLinkCorners: true,
    },
    tool: normalizeToolForProject(project.tools[0], project),
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })
  assert(
    !parallelReport.settingRows.some((row) => row.label === translate('booklet.label.roundLinkCorners')),
    'parallel pockets must not report round link corners (a documented no-op)',
  )

  const disabledReport = buildOperationBookletReport({
    project,
    operation: { ...operation, kind: 'pocket', pocketPattern: 'offset', roundLinkCorners: false },
    tool: normalizeToolForProject(project.tools[0], project),
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })
  assert(
    !disabledReport.settingRows.some((row) => row.label === translate('booklet.label.roundLinkCorners')),
    'disabled round link corners must not be reported for offset pockets',
  )
}

function testReportIncludesTrochoidalSettings(): void {
  console.log('Testing operation booklet reports trochoidal settings...')
  const { project, operation, toolpath } = fixture()
  const report = buildOperationBookletReport({
    project,
    operation: {
      ...operation,
      kind: 'edge_route_inside',
      pass: 'rough',
      edgeStrategy: 'trochoidal',
      trochoidalCutWidth: 9,
      trochoidalAdvance: 0.1,
      machiningOrder: 'feature_first',
    },
    tool: normalizeToolForProject(project.tools[0], project),
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })

  assert(report.settingRows.some((row) => row.label === translate('booklet.label.edgeStrategy') && row.value === translate('booklet.edgeStrategy.trochoidal')), 'trochoidal strategy should be reported')
  assert(report.settingRows.some((row) => row.label === translate('booklet.label.trochoidalCutWidth') && row.value === '9 mm'), 'trochoidal cut width should be reported in project units')
  assert(report.settingRows.some((row) => row.label === translate('booklet.label.trochoidalAdvance') && row.value === '0.1 × D'), 'trochoidal advance should be reported as a cutter-diameter ratio')
  assert(!report.settingRows.some((row) => row.label === translate('booklet.label.stepover')), 'trochoidal routing should not report its unused stepover setting')
  assert(report.settingRows.some((row) => row.label === translate('booklet.label.machiningOrder') && row.value === translate('booklet.machiningOrder.featureFirst')), 'trochoidal routing honours machining order, so the booklet must report it')
}

function testReportIncludesTrochoidalEdgeSettingsResolvedFromTool(): void {
  console.log('Testing operation booklet resolves unset trochoidal edge settings from the tool...')
  const { project, operation, toolpath } = fixture()
  const tool = normalizeToolForProject(project.tools[0], project)
  const trochoidalEdge: Operation = {
    ...operation,
    kind: 'edge_route_inside',
    pass: 'rough',
    edgeStrategy: 'trochoidal',
  }

  // Both fields deliberately left unset — the common case, since the derived
  // defaults are good. They track the tool until edited, and the printout must
  // show the channel that will actually be cut.
  const derived = buildOperationBookletReport({
    project,
    operation: trochoidalEdge,
    tool,
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })

  const expectedWidth = `${tool.diameter * 1.5} mm`
  assert(
    derived.settingRows.some((row) => row.label === translate('booklet.label.trochoidalCutWidth') && row.value === expectedWidth),
    `unset cut width must resolve against the tool (expected ${expectedWidth})`,
  )
  assert(
    derived.settingRows.some((row) => row.label === translate('booklet.label.trochoidalAdvance') && row.value === '0.1 × D'),
    'unset advance must resolve to the 0.1 x D default rather than reporting zero',
  )
  assert(
    !derived.settingRows.some((row) => row.label === translate('booklet.label.trochoidalCutWidth') && row.value === '0 mm'),
    'a zero cut width contradicts the toolpath on the shop-floor document',
  )
  assert(
    !derived.settingRows.some((row) => row.label === translate('booklet.label.trochoidalAdvance') && row.value === '0 × D'),
    'a zero advance contradicts the toolpath on the shop-floor document',
  )

  // The counterpart direction: an explicit edit pins the value, so it must win
  // over the derived one. Both values are chosen to differ from what the 6 mm
  // fixture tool would derive (9 mm and 0.1), or the assertions prove nothing.
  const pinned = buildOperationBookletReport({
    project,
    operation: { ...trochoidalEdge, trochoidalCutWidth: 11, trochoidalAdvance: 0.25 },
    tool,
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })

  assert(
    pinned.settingRows.some((row) => row.label === translate('booklet.label.trochoidalCutWidth') && row.value === '11 mm'),
    'an explicitly edited cut width must be reported as edited, not re-derived from the tool',
  )
  assert(
    pinned.settingRows.some((row) => row.label === translate('booklet.label.trochoidalAdvance') && row.value === '0.25 × D'),
    'an explicitly edited advance must be reported as edited, not replaced by the default',
  )

  // No tool to derive from. There is nothing honest to print, but the booklet
  // still has to build: the report already carries the no-tool warning that
  // explains the zero, and it cannot be the thing that throws.
  const toolless = buildOperationBookletReport({
    project,
    operation: trochoidalEdge,
    tool: null,
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })

  assert(
    toolless.settingRows.some((row) => row.label === translate('booklet.label.trochoidalCutWidth') && row.value === '0 mm'),
    'with no tool there is no width to derive, so the row falls back to zero',
  )
  assert(
    toolless.warnings.includes(translate('warnings.bookletNoTool')),
    'the zero width is only honest because the no-tool warning explains it',
  )
}

function testReportIncludesTrochoidalCarveSettings(): void {
  console.log('Testing operation booklet reports trochoidal Engrave settings...')
  const { project, operation, toolpath } = fixture()
  const tool = normalizeToolForProject(project.tools[0], project)

  // Cut width deliberately left unset — it tracks the tool until edited, and the
  // printout must show the width that will actually be cut, not a placeholder.
  const report = buildOperationBookletReport({
    project,
    operation: {
      ...operation,
      kind: 'follow_line',
      carveStrategy: 'trochoidal',
      cutDirection: 'climb',
    },
    tool,
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })

  assert(
    report.settingRows.some((row) => row.label === translate('booklet.label.edgeStrategy') && row.value === translate('booklet.carveStrategy.trochoidal')),
    'trochoidal Engrave must name the slot strategy, so the printout cannot be read as a tool-width groove',
  )
  const expectedWidth = `${tool.diameter * 1.5} mm`
  assert(
    report.settingRows.some((row) => row.label === translate('booklet.label.trochoidalCutWidth') && row.value === expectedWidth),
    `unset cut width must resolve against the tool (expected ${expectedWidth})`,
  )
  assert(
    report.settingRows.some((row) => row.label === translate('booklet.label.trochoidalAdvance') && row.value === '0.1 × D'),
    'unset advance must resolve to the 0.1 x D default rather than reporting zero',
  )
  assert(
    report.settingRows.some((row) => row.label === translate('booklet.label.cutDirection') && row.value === translate('booklet.cutDirection.climb')),
    'trochoidal Engrave derives its orbit sense from cutDirection, so the booklet must report it',
  )

  // A direct Engrave must be unchanged: no strategy, width, or direction rows.
  const direct = buildOperationBookletReport({
    project,
    operation: { ...operation, kind: 'follow_line', carveStrategy: 'direct' },
    tool,
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })
  assert(
    !direct.settingRows.some((row) => row.label === translate('booklet.label.trochoidalCutWidth')),
    'direct Engrave must not report a trochoidal cut width',
  )
  assert(
    !direct.settingRows.some((row) => row.label === translate('booklet.label.cutDirection')),
    'direct Engrave has no cut-direction setting, so the booklet must not invent one',
  )
}

async function testPdfSmoke(): Promise<void> {
  console.log('Testing operation booklet PDF smoke output...')
  const { project, operation, toolpath } = fixture()
  const pdfBytes = await createOperationBookletPdf({
    project,
    operation,
    tool: normalizeToolForProject(project.tools[0], project),
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })

  assert(pdfBytes.byteLength > 500, `expected non-empty PDF, got ${pdfBytes.byteLength} bytes`)
  const header = new TextDecoder().decode(pdfBytes.slice(0, 5))
  assert(header === '%PDF-', `expected PDF header, got ${header}`)
}

function testLocalizedReportContent(): void {
  console.log('Testing localized operation booklet report content...')
  const { project, operation, toolpath } = fixture()
  setActiveLocale('zh-CN')
  try {
    const report = buildOperationBookletReport({
      project,
      operation,
      tool: normalizeToolForProject(project.tools[0], project),
      toolpath,
      generatedAt: new Date('2026-06-04T12:00:00Z'),
    })
    assert(report.units === translate('booklet.units.millimeter'), 'unit word should use the active catalog')
    assert(report.settingRows.some((row) => row.label === translate('booklet.label.cutDirection') && row.value === translate('booklet.cutDirection.climb')), 'localized cut-direction row should be present')
    assert(report.toolpathStats.some((row) => row.label === translate('booklet.label.estimatedFeedTime')), 'localized toolpath rows should be present')
  } finally {
    resetI18nStoreForTests()
  }
}

async function testPdfUnicodeFontRetriesAndUsesBold(): Promise<void> {
  console.log('Testing operation booklet Unicode PDF font retry and bold output...')
  const { project, operation, toolpath } = fixture()
  const originalFetch = globalThis.fetch
  let fontRequests = 0
  const requestedUrls: string[] = []
  globalThis.fetch = async (input) => {
    fontRequests += 1
    requestedUrls.push(String(input))
    if (fontRequests === 1) return new Response(null, { status: 503 })
    const fontPath = String(input).includes('-bold.ttf')
      ? '../../../public/fonts/noto-sans-sc-booklet-bold.ttf'
      : '../../../public/fonts/noto-sans-sc-booklet.ttf'
    return new Response(await readFile(new URL(fontPath, import.meta.url)))
  }
  setActiveLocale('zh-CN')
  try {
    project.meta.name = '中文项目'
    toolpath.warnings = [{ code: 'debug', params: { text: translate('warnings.noToolAssigned') } }]
    let firstAttemptFailed = false
    try {
      await createOperationBookletPdf({
        project,
        operation,
        tool: normalizeToolForProject(project.tools[0], project),
        toolpath,
        generatedAt: new Date('2026-06-04T12:00:00Z'),
      })
    } catch {
      firstAttemptFailed = true
    }
    assert(firstAttemptFailed, 'failed font fetch should reject the first PDF attempt')

    const pdfBytes = await createOperationBookletPdf({
      project,
      operation,
      tool: normalizeToolForProject(project.tools[0], project),
      toolpath,
      generatedAt: new Date('2026-06-04T12:00:00Z'),
    })
    assert(fontRequests === 4, `expected retry to request both fonts again, got ${fontRequests} requests`)
    assert(requestedUrls.some((url) => url.includes('noto-sans-sc-booklet.ttf')), 'regular Unicode font should be requested')
    assert(requestedUrls.some((url) => url.includes('noto-sans-sc-booklet-bold.ttf')), 'bold Unicode font should be requested')
    assert(pdfBytes.byteLength > 200_000, `expected both embedded Unicode font assets, got ${pdfBytes.byteLength} bytes`)
    assert(new TextDecoder().decode(pdfBytes.slice(0, 5)) === '%PDF-', 'Unicode output should be a PDF')
  } finally {
    globalThis.fetch = originalFetch
    resetI18nStoreForTests()
  }
}

/**
 * Pins a deliberate behaviour change from the shared-effectiveFeed refactor
 * (#256). The booklet previously priced cut moves at `operation.feed` with no
 * fallback, so an operation with `feed: 0` reported "Unavailable (invalid
 * feed)". It now falls back to `tool.defaultFeed`, matching what the
 * postprocessor actually emits for that operation.
 *
 * `Operation.feed` is a required number defaulting to `tool.defaultFeed`, so
 * this only fires when a user explicitly zeroes the feed. The trade is that the
 * booklet stops warning and instead reports the feed the machine will really
 * run — deliberate, and pinned here so it cannot be reverted by accident.
 */
function testFeedTimeFallsBackToToolDefaultFeed(): void {
  console.log('Testing estimated feed time falls back to the tool default when operation feed is 0...')
  const { project, operation } = fixture()
  const tool = normalizeToolForProject(project.tools[0], project)
  // 20 mm at the tool default 800 mm/min = 1.5 s.
  const toolpath: ToolpathResult = {
    operationId: operation.id,
    warnings: [],
    bounds: null,
    moves: [{ kind: 'cut', from: { x: 0, y: 0, z: 0 }, to: { x: 20, y: 0, z: 0 } }],
  }
  const report = buildOperationBookletReport({
    project,
    operation: { ...operation, feed: 0 },
    tool,
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })

  assert(tool.defaultFeed === 800, `fixture tool default feed should be 800, got ${tool.defaultFeed}`)
  assert(
    report.toolpathStats.some((row) => row.label === translate('booklet.label.estimatedFeedTime')
      && row.value === translate('booklet.value.estimatedFeedTime', { duration: '1.5 s' })),
    'feed time should use tool.defaultFeed when operation.feed is 0, not report an invalid feed',
  )
}

function testFeedTimeUsesScaledSlotFeed(): void {
  console.log('Testing estimated feed time prices slot-feed fragments at the scaled feed...')
  const { project, operation } = fixture()
  const toolpath: ToolpathResult = {
    operationId: operation.id,
    warnings: [],
    bounds: null,
    moves: [
      // 20 mm at the full 800 mm/min = 1.5 s, plus 20 mm slotting at 10%
      // (80 mm/min) = 15 s. Pricing both at the full feed would report 3 s.
      { kind: 'cut', from: { x: 0, y: 0, z: 0 }, to: { x: 20, y: 0, z: 0 } },
      { kind: 'cut', from: { x: 20, y: 0, z: 0 }, to: { x: 40, y: 0, z: 0 }, feedScale: 0.1 },
    ],
  }
  const report = buildOperationBookletReport({
    project,
    operation: { ...operation, pocketSlotFeedPercent: 10 },
    tool: normalizeToolForProject(project.tools[0], project),
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })

  assert(
    report.toolpathStats.some((row) => row.label === translate('booklet.label.estimatedFeedTime') && row.value === translate('booklet.value.estimatedFeedTime', { duration: '16.5 s' })),
    'feed time should price feedScale fragments at the scaled feed',
  )
  assert(
    report.settingRows.some((row) => row.label === translate('booklet.label.slotFeed') && row.value === translate('booklet.value.slotFeed', { percent: 10 })),
    'slot feed setting should be reported',
  )
}

function testReportIncludesEngagementModeRow(): void {
  console.log('Testing operation booklet reports the engagement feed mode...')
  const { project, operation, toolpath } = fixture()
  const tool = normalizeToolForProject(project.tools[0], project)

  const engagement = buildOperationBookletReport({
    project,
    operation: { ...operation, pocketFeedReduction: 'engagement' },
    tool,
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })
  assert(
    engagement.settingRows.some((row) => row.label === translate('booklet.label.engagementMode') && row.value === translate('booklet.engagementMode.engagementFeed')),
    'the engagement reduction should be reported when set to engagement',
  )

  const slotsOnly = buildOperationBookletReport({
    project,
    operation: { ...operation, pocketFeedReduction: 'slots_only' },
    tool,
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })
  assert(
    !slotsOnly.settingRows.some((row) => row.label === translate('booklet.label.engagementMode')),
    'the slots_only reduction should not be reported',
  )

  const unset = buildOperationBookletReport({
    project,
    operation,
    tool,
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })
  assert(
    !unset.settingRows.some((row) => row.label === translate('booklet.label.engagementMode')),
    'an unset reduction should default to slots_only and not be reported',
  )
}

/**
 * Issue #616's one deliberate behaviour change: surface_clean gets the control
 * and the engine honours it, so the booklet now prints the feed-reduction rows
 * it always printed for pocket. A cell the declaration declines must stay off
 * the sheet even when a stale stored value says otherwise.
 */
function testReportIncludesSurfaceCleanFeedReductionRows(): void {
  console.log('Testing surface_clean prints the feed-reduction rows...')
  const { project, operation, toolpath } = fixture()
  const tool = normalizeToolForProject(project.tools[0], project)

  const engagement = buildOperationBookletReport({
    project,
    operation: {
      ...operation,
      kind: 'surface_clean',
      pass: 'rough',
      pocketSlotFeedPercent: 60,
      pocketFeedReduction: 'engagement',
    },
    tool,
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })
  assert(
    engagement.settingRows.some((row) => row.label === translate('booklet.label.slotFeed') && row.value === translate('booklet.value.slotFeed', { percent: 60 })),
    'surface_clean runs the slot-feed reduction, so the sheet must carry it',
  )
  assert(
    engagement.settingRows.some((row) => row.label === translate('booklet.label.engagementMode') && row.value === translate('booklet.engagementMode.engagementFeed')),
    'surface_clean set to engagement mode prints the feed-reduction row (#616)',
  )

  const slotsOnly = buildOperationBookletReport({
    project,
    operation: { ...operation, kind: 'surface_clean', pass: 'rough', pocketFeedReduction: 'slots_only' },
    tool,
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })
  assert(
    !slotsOnly.settingRows.some((row) => row.label === translate('booklet.label.engagementMode')),
    'slots_only stays unreported on surface_clean exactly as on pocket',
  )

  const relieved = buildOperationBookletReport({
    project,
    operation: { ...operation, kind: 'surface_clean', cornerRelief: 'dogbone' },
    tool,
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })
  assert(
    !relieved.settingRows.some((row) => row.label === translate('booklet.label.cornerRelief')),
    'corner relief does not apply to surface_clean; a stale stored style must not print',
  )
}

/** The clean-wall-corners row follows the same declaration (#616): it prints
 *  for surface_clean (which the generator honours) and stays silent for the
 *  kinds whose row declines the control. */
function testReportCleanWallCornersFollowsTheDeclaration(): void {
  console.log('Testing clean wall corners booklet rows follow the declaration...')
  const { project, operation, toolpath } = fixture()
  const tool = normalizeToolForProject(project.tools[0], project)
  const base = {
    roundOutsideCorners: true,
    cleanWallCorners: true as const,
  }

  const cleanup = buildOperationBookletReport({
    project,
    operation: { ...operation, kind: 'surface_clean', ...base },
    tool,
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })
  assert(
    cleanup.settingRows.some((row) => row.label === translate('booklet.label.cleanWallCorners') && row.value === translate('booklet.value.enabled')),
    'surface_clean honours wall-corner cleanup, so the sheet must say so',
  )

  const rough = buildOperationBookletReport({
    project,
    operation: { ...operation, kind: 'rough_surface', ...base },
    tool,
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })
  assert(
    rough.settingRows.some((row) => row.label === translate('booklet.label.cleanWallCorners')
      && row.value === translate('booklet.value.enabled')),
    'rough_surface honours wall-corner cleanup since #633, so the sheet must say so',
  )

  // The kind that still declines it: cleanup's floor rings come from a builder
  // with no wall-cleanup hook, so a stale stored flag must not reach the sheet.
  const cleanupKind = buildOperationBookletReport({
    project,
    operation: { ...operation, kind: 'finish_surface_cleanup', ...base },
    tool,
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })
  assert(
    !cleanupKind.settingRows.some((row) => row.label === translate('booklet.label.cleanWallCorners')),
    'finish_surface_cleanup declines wall-corner cleanup; a stale stored flag must not print',
  )
}

async function testGermanLabelLayout(): Promise<void> {
  console.log('Testing German booklet label layout...')
  const { project, operation, toolpath } = fixture()
  setActiveLocale('de')
  try {
    // A pocket operation with machiningOrder produces the longest single-word
    // label in German. It must be stacked above its value, not character-wrapped.
    const report = buildOperationBookletReport({
      project,
      operation: {
        ...operation,
        kind: 'pocket',
        machiningOrder: 'feature_first',
      },
      tool: normalizeToolForProject(project.tools[0], project),
      toolpath,
      generatedAt: new Date('2026-06-04T12:00:00Z'),
    })

    const row = report.settingRows.find(
      (r) => r.label === translate('booklet.label.machiningOrder'),
    )
    assert(row !== undefined, 'machining order row should exist for pocket operation')
    assert(
      row!.value === translate('booklet.machiningOrder.featureFirst'),
      'machining order value should be localized',
    )
    const pdfDoc = await PDFDocument.create()
    const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold)
    assert(
      shouldStackRowLabel(row!.label, bold),
      'the long German machining-order label should be stacked above its value',
    )
    assert(
      !shouldStackRowLabel(translate('booklet.label.feed'), bold),
      'short labels should retain the compact inline layout',
    )
  } finally {
    resetI18nStoreForTests()
  }
}

async function testGermanPdfSmoke(): Promise<void> {
  console.log('Testing German booklet PDF smoke output...')
  const { project, operation, toolpath } = fixture()
  setActiveLocale('de')
  try {
    const pdfBytes = await createOperationBookletPdf({
      project,
      operation: {
        ...operation,
        kind: 'pocket',
        machiningOrder: 'feature_first',
        roundOutsideCorners: true,
      },
      tool: normalizeToolForProject(project.tools[0], project),
      toolpath,
      generatedAt: new Date('2026-06-04T12:00:00Z'),
    })
    assert(pdfBytes.byteLength > 500, `expected non-empty PDF, got ${pdfBytes.byteLength} bytes`)
    assert(new TextDecoder().decode(pdfBytes.slice(0, 5)) === '%PDF-', 'expected PDF header')
  } finally {
    resetI18nStoreForTests()
  }
}

/** The pattern rows follow the declared table (#618): rough_surface now
 *  renders the control, so its sheet must print the pattern and raster angle.
 *  The inline four-kind list this replaces excluded rough_surface, which would
 *  have shown a pattern-driven operation with no pattern on it. */
function testReportPatternRowFollowsTakesPocketPattern(): void {
  console.log('Testing rough_surface prints the pattern rows...')
  const { project, operation, toolpath } = fixture()
  const tool = normalizeToolForProject(project.tools[0], project)
  const report = buildOperationBookletReport({
    project,
    operation: { ...operation, kind: 'rough_surface', pass: 'rough', pocketPattern: 'parallel', pocketAngle: 30 },
    tool,
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })
  assert(
    report.settingRows.some((row) => row.label === translate('booklet.label.pattern') && row.value === 'parallel'),
    'rough_surface takes a pocket pattern; the sheet must say which one',
  )
  assert(
    report.settingRows.some((row) => row.label === translate('booklet.label.pocketAngle')),
    'rough_surface renders the raster-angle field, so the sheet must print it',
  )
}

/**
 * The setup section (issue #946). A booklet is read at the machine, so for a
 * project with more than one setup it says which program the operation is in
 * and how the stock is turned, marks a target cut from the other face, and
 * gives heights as the machine runs them rather than in stock space.
 */
function testReportSetupSection(): void {
  console.log('Testing the booklet names the setup and reads heights in its frame...')
  const { project, operation } = fixture()
  const tool = normalizeToolForProject(project.tools[0], project)
  const generatedAt = new Date('2026-06-04T12:00:00Z')
  const row = (rows: Array<{ label: string; value: string }>, key: Parameters<typeof translate>[0]) =>
    rows.find((entry) => entry.label === translate(key))?.value

  // One setup: no section, and nothing else changes.
  const single = syncProjectSetups({ ...project, operations: [operation] })
  const singleOperation = single.operations[0]
  const topToolpath: ToolpathResult = {
    operationId: operation.id,
    warnings: [],
    bounds: { minX: 5, minY: 5, minZ: 12, maxX: 25, maxY: 21, maxZ: 25 },
    moves: [{ kind: 'cut', from: { x: 5, y: 5, z: 12 }, to: { x: 25, y: 5, z: 12 } }],
  }
  const singleReport = buildOperationBookletReport({ project: single, operation: singleOperation, tool, toolpath: topToolpath, generatedAt })
  assert(singleReport.setupRows.length === 0, 'a single-setup booklet has no setup section')
  assert(singleReport.targetSummary === 'Pocket Region', 'and its target is listed plainly')
  assert(row(singleReport.toolpathStats, 'booklet.label.bottomZ') === '12 mm', 'and its heights are stock heights')

  // Two setups, the operation cut from Bottom: the through pocket was drawn on Top.
  const two = withBottomSetup(single, {
    operationIds: [operation.id],
    setup: {
      name: 'Underside',
      notes: 'Flip toward you.\nSeat on the dowels.',
      registration: [{ id: 'r1', kind: 'dowel', target: { type: 'feature', featureId: 'f-pocket' } }],
    },
  })
  const bottomOperation = two.operations[0]
  // The same cut as a Bottom operation stores it: 8 up from the bottom face, clearance under the stock.
  const stockSpace: ToolpathResult = {
    operationId: operation.id,
    warnings: [],
    bounds: { minX: 5, minY: 59, minZ: -5, maxX: 25, maxY: 75, maxZ: 8 },
    moves: [
      { kind: 'rapid', from: { x: 5, y: 75, z: -5 }, to: { x: 5, y: 75, z: -5 } },
      { kind: 'cut', from: { x: 5, y: 75, z: 8 }, to: { x: 25, y: 75, z: 8 } },
    ],
  }
  const report = buildOperationBookletReport({ project: two, operation: bottomOperation, tool, toolpath: stockSpace, generatedAt })
  assert(row(report.setupRows, 'booklet.label.setup') === '02 · Underside', `the setup row names the program: ${row(report.setupRows, 'booklet.label.setup')}`)
  assert(row(report.setupRows, 'booklet.label.setupTurn') === translate('booklet.value.setupBottom', { axis: 'X' }), 'the turn row says how the stock is flipped')
  assert(row(report.setupRows, 'booklet.label.registration') === `${translate('booklet.registration.dowel')} Pocket Region`, 'registration names its reference')
  assert(row(report.setupRows, 'booklet.label.setupNotes') === 'Flip toward you. Seat on the dowels.', 'operator notes are included')
  assert(report.targetSummary === translate('booklet.target.crossFace', { name: 'Pocket Region' }), 'a target cut from the other face is marked')
  // Stock Z 8 is 12 below the face that is up (20 − 8); clearance −5 is 25.
  assert(row(report.toolpathStats, 'booklet.label.bottomZ') === '12 mm', `bottom Z is read in the setup: ${row(report.toolpathStats, 'booklet.label.bottomZ')}`)
  assert(row(report.toolpathStats, 'booklet.label.topZ') === '25 mm', `top Z is read in the setup: ${row(report.toolpathStats, 'booklet.label.topZ')}`)
  assert(stockSpace.bounds?.minZ === -5, 'the toolpath handed in is not written to')

  // The Top operation of the same project.
  const topInTwo = withBottomSetup(single, { setup: { name: 'Underside' } })
  const topReport = buildOperationBookletReport({ project: topInTwo, operation: topInTwo.operations[0], tool, toolpath: topToolpath, generatedAt })
  assert(row(topReport.setupRows, 'booklet.label.setup') === '01 · Top', 'the Top operation is in program 01')
  assert(row(topReport.setupRows, 'booklet.label.setupTurn') === translate('booklet.value.setupTop'), 'with the top face up')
  assert(row(topReport.setupRows, 'booklet.label.registration') === translate('booklet.value.registrationNone'), 'and no registration declared')
  assert(row(topReport.setupRows, 'booklet.label.setupNotes') === undefined, 'no notes row without notes')
  assert(topReport.targetSummary === 'Pocket Region', 'a same-face target is not marked')
  assert(row(report.setupRows, 'booklet.label.indexing') === undefined, 'a block setup carries no A instruction')

  // A rotary bar: even a single Top setup has a section, because the operator
  // sets A by hand (#1054 slice 2), and the row says which angle.
  const rotary: Project = {
    ...single,
    meta: { ...single.meta, projectType: 'rotary' },
    stock: roundStock(20, 100, 'x'),
    origin: { name: 'Origin', x: 0, y: 10, z: 20, visible: true },
  }
  const rotaryReport = buildOperationBookletReport({
    project: rotary,
    operation: rotary.operations[0],
    tool,
    toolpath: topToolpath,
    generatedAt,
  })
  assert(row(rotaryReport.setupRows, 'booklet.label.setup') === '01 · Top', 'a single-setup rotary bar gets a setup section')
  assert(row(rotaryReport.setupRows, 'booklet.label.setupTurn') === translate('booklet.value.setupTop'), 'with the top face up')
  assert(
    row(rotaryReport.setupRows, 'booklet.label.indexing') === translate('booklet.value.indexingTop'),
    `the Top row says A0: ${row(rotaryReport.setupRows, 'booklet.label.indexing')}`,
  )

  const rotaryTwo = withBottomSetup(rotary, { axis: 'x', operationIds: [operation.id], setup: { name: 'Underside' } })
  const rotaryBottom = rotaryTwo.operations.find((entry) => entry.id === operation.id)!
  const rotaryBottomReport = buildOperationBookletReport({
    project: rotaryTwo,
    operation: rotaryBottom,
    tool,
    toolpath: stockSpace,
    generatedAt,
  })
  assert(
    row(rotaryBottomReport.setupRows, 'booklet.label.indexing') === translate('booklet.value.indexingBottom'),
    `the Bottom row says A180 about the bar: ${row(rotaryBottomReport.setupRows, 'booklet.label.indexing')}`,
  )
  assert(
    row(rotaryBottomReport.setupRows, 'booklet.label.setupTurn') === translate('booklet.value.setupBottom', { axis: 'X' }),
    'and the turn is still the stored flip',
  )
}

/**
 * #1045 slice B: the sheet says which way the passes travel, because an
 * operator cannot tell along from around by looking at the job. Missing reads
 * as along — the motion every saved rotary operation was cut with — and the row
 * sits directly after Stock to leave.
 */
function testReportRotaryPassesRow(): void {
  console.log('Testing rotary operations print the Passes row...')
  const { project, operation, toolpath } = fixture()
  const tool = normalizeToolForProject(project.tools[0], project)
  const label = translate('cam.rotary.passes')
  const reportFor = (rotaryPassDirection?: 'along' | 'around') => buildOperationBookletReport({
    project,
    operation: { ...operation, kind: 'rotary_finish', rotaryPassDirection },
    tool,
    toolpath,
    generatedAt: new Date('2026-06-04T12:00:00Z'),
  })

  const missing = reportFor()
  const passesRow = missing.settingRows.find((row) => row.label === label)
  assert(passesRow?.value === translate('cam.rotary.passAlong'), 'a missing Passes value prints as along')
  const labels = missing.settingRows.map((row) => row.label)
  assert(
    labels.indexOf(label) === labels.indexOf(translate('cam.operation.stockToLeaveRadial')) + 1,
    'the Passes row follows Stock to leave',
  )

  for (const kind of ['rotary_rough', 'rotary_finish'] as const) {
    const report = buildOperationBookletReport({
      project,
      operation: { ...operation, kind, rotaryPassDirection: 'around' },
      tool,
      toolpath,
      generatedAt: new Date('2026-06-04T12:00:00Z'),
    })
    assert(
      report.settingRows.some((row) => row.label === label && row.value === translate('cam.rotary.passAround')),
      `${kind} set to around prints Around the bar`,
    )
  }
  const along = reportFor('along')
  assert(
    along.settingRows.some((row) => row.label === label && row.value === translate('cam.rotary.passAlong')),
    'an explicit along value prints Along the bar',
  )
}

testReportContent()
testReportTimeIncludesRapidsWhenTheMachineStatesSpeeds()
testReportSetupSection()
testReportRotaryPassesRow()
testFeedTimeFallsBackToToolDefaultFeed()
testFeedTimeUsesScaledSlotFeed()
testReportIncludesEngagementModeRow()
testReportIncludesSurfaceCleanFeedReductionRows()
testReportCleanWallCornersFollowsTheDeclaration()
testReportPatternRowFollowsTakesPocketPattern()
testReportIncludesEnabledRoundOutsideCorners()
testReportIncludesTheEntryStrategyRow()
testReportIncludesEnabledRoundLinkCorners()
testReportIncludesRoundLinkCornersForSeededCleanup()
testReportOmitsRoundLinkCornersWhenInapplicable()
testReportIncludesTrochoidalSettings()
testReportIncludesTrochoidalEdgeSettingsResolvedFromTool()
testReportIncludesTrochoidalCarveSettings()
testLocalizedReportContent()
await testGermanLabelLayout()
await testPdfSmoke()
await testGermanPdfSmoke()
await testPdfUnicodeFontRetriesAndUsesBold()

// followModelSurface prints only on Offset/Parallel rough_surface when enabled.
{
  const { project, operation, toolpath } = fixture()
  const tool = normalizeToolForProject(project.tools[0], project)
  const label = translate('cam.operation.followModelSurface')
  const makeReport = (patch: Partial<Operation>) => buildOperationBookletReport({
    project,
    operation: { ...operation, kind: 'rough_surface', pass: 'rough', ...patch },
    tool,
    toolpath,
    generatedAt: new Date('2026-12-22T12:00:00Z'),
  })
  assert(!makeReport({ followModelSurface: false }).settingRows.some((r) => r.label === label), 'followModelSurface hidden when false')
  assert(makeReport({ followModelSurface: true, pocketPattern: 'offset' }).settingRows.some((r) => r.label === label), 'followModelSurface printed for offset')
  assert(makeReport({ followModelSurface: true, pocketPattern: 'parallel' }).settingRows.some((r) => r.label === label), 'followModelSurface printed for parallel')
  assert(!makeReport({ followModelSurface: true, pocketPattern: 'seeded_offset' }).settingRows.some((r) => r.label === label), 'followModelSurface hidden for seeded_offset')
  assert(!makeReport({ followModelSurface: true, pocketPattern: 'trochoidal' }).settingRows.some((r) => r.label === label), 'followModelSurface hidden for trochoidal')
  const seededStoredReport = makeReport({
    followModelSurface: true,
    pocketPattern: 'seeded_offset',
    roundOutsideCorners: true,
    roundLinkCorners: true,
    cleanWallCorners: true,
  })
  assert(seededStoredReport.settingRows.some((r) => r.label === translate('booklet.label.roundLinkCorners')), 'seeded_offset keeps roundLinkCorners even when followModelSurface is saved true')
  assert(seededStoredReport.settingRows.some((r) => r.label === translate('booklet.label.cleanWallCorners')), 'seeded_offset keeps cleanWallCorners even when followModelSurface is saved true')
  const suppressedReport = makeReport({
    followModelSurface: true,
    pocketPattern: 'offset',
    xyLeadStrategy: 'arc',
    roundOutsideCorners: true,
    roundLinkCorners: true,
    cleanWallCorners: true,
    stockToLeaveRadial: 0,
  })
  assert(!suppressedReport.settingRows.some((r) => r.label === translate('booklet.label.xyLeadStrategy')), 'xyLeadStrategy omitted when followModelSurface is enabled')
  assert(!suppressedReport.settingRows.some((r) => r.label === translate('booklet.label.roundLinkCorners')), 'roundLinkCorners omitted when followModelSurface is enabled')
  assert(!suppressedReport.settingRows.some((r) => r.label === translate('booklet.label.cleanWallCorners')), 'cleanWallCorners omitted when followModelSurface is enabled')
  assert(suppressedReport.settingRows.some((r) => r.label === translate('booklet.label.roundOutsideCorners')), 'roundOutsideCorners kept for offset followModelSurface')
  const parallelReport = makeReport({
    followModelSurface: true,
    pocketPattern: 'parallel',
    roundOutsideCorners: true,
  })
  assert(!parallelReport.settingRows.some((r) => r.label === translate('booklet.label.roundOutsideCorners')), 'roundOutsideCorners omitted for parallel followModelSurface')
}

console.log('operation booklet tests passed')
