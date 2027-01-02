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
 * Tests for the declared CAM operation field order and grouping (issue #559).
 *
 * The registry's whole value is that it is the *only* place a field's position
 * is decided, so these tests assert the structural properties that claim
 * depends on: one row per field id, every row in a declared group, no field
 * that can never be reached, and no operation kind that renders an empty panel.
 *
 * Run with: npx tsx src/components/cam/operationFields.test.ts
 */

import {
  OPERATION_FIELDS,
  OPERATION_FIELD_GROUPS,
  OPERATION_FIELD_GROUP_IDS,
  OPERATION_FIELD_IDS,
  operationFieldsForGroup,
  operationGroupSummaryField,
  operationNoteShowsTextarea,
  resolvedEntryStrategy,
  stockRadialRefVariant,
  type OperationFieldId,
} from './operationFields'
import {
  defaultTool,
  type DrillType,
  type EntryStrategy,
  type Operation,
  type OperationKind,
  type OperationPass,
  type PocketPattern,
} from '../../types/project'
import { isRestSource } from '../../engine/operations/operationChains'
import { CLEARING_CONTROL_SUPPORT, clearingControlApplies } from '../../engine/toolpaths/clearingControls'
import { supportsContinuousRamp } from '../../engine/toolpaths/entry'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

const ALL_KINDS: OperationKind[] = [
  'pocket',
  'v_carve',
  'v_carve_medial',
  'edge_route_inside',
  'edge_route_outside',
  'surface_clean',
  'rotary_rough',
  'rotary_finish',
  'rough_surface',
  'finish_surface',
  'finish_surface_cleanup',
  'follow_line',
  'drilling',
]

const ALL_PASSES: OperationPass[] = ['rough', 'finish']
// seeded_offset included (issue #616): despite the exhaustive-enumeration
// comment below, nothing here constructed a seeded operation before, so the
// roundLinkCorners row #554 added was never exercised.
const ALL_PATTERNS: PocketPattern[] = ['offset', 'seeded_offset', 'parallel', 'waterline']
const ALL_DRILL_TYPES: DrillType[] = ['simple', 'peck', 'dwell', 'chip_breaking', 'helical', 'countersink']
const ALL_ENTRY_STRATEGIES: EntryStrategy[] = ['plunge', 'helix', 'ramp', 'continuous_ramp']

function makeOperation(overrides: Partial<Operation> = {}): Operation {
  return {
    id: 'op',
    name: 'op',
    kind: 'pocket',
    pass: 'rough',
    enabled: true,
    showToolpath: true,
    debugToolpath: false,
    target: { source: 'features', featureIds: ['f1'] },
    toolRef: null,
    stepdown: 1,
    stepover: 0.5,
    feed: 100,
    plungeFeed: 50,
    rpm: 10000,
    pocketPattern: 'offset',
    pocketAngle: 0,
    stockToLeaveRadial: 0,
    stockToLeaveAxial: 0,
    finishWalls: false,
    finishFloor: false,
    carveDepth: 1,
    maxCarveDepth: 3,
    ...overrides,
  }
}

/**
 * Every operation shape the panel can be shown for. Small enough to enumerate
 * exhaustively, which is the point: a coverage claim over a sampled space would
 * not prove that a field is reachable.
 */
function everyOperationShape(): Operation[] {
  const shapes: Operation[] = []
  for (const kind of ALL_KINDS) {
    for (const pass of ALL_PASSES) {
      for (const pocketPattern of ALL_PATTERNS) {
        for (const drillType of ALL_DRILL_TYPES) {
          for (const entryStrategy of ALL_ENTRY_STRATEGIES) {
            for (const edgeStrategy of ['contour', 'trochoidal'] as const) {
              for (const carveStrategy of ['direct', 'trochoidal'] as const) {
                for (const flags of [false, true]) {
                  shapes.push(makeOperation({
                    kind,
                    pass,
                    pocketPattern,
                    drillType,
                    entryStrategy,
                    edgeStrategy,
                    carveStrategy,
                    finishFloor: flags,
                    roundOutsideCorners: flags,
                    waterlineAdaptiveRefinement: flags,
                    // #1237: the helix row is an around-pass setting.
                    ...(flags ? { rotaryPassDirection: 'around' as const } : {}),
                  }))
                }
              }
            }
          }
        }
      }
    }
  }
  return shapes
}

function testEveryDeclaredIdHasExactlyOneRow() {
  const seen = new Map<OperationFieldId, number>()
  for (const field of OPERATION_FIELDS) {
    seen.set(field.id, (seen.get(field.id) ?? 0) + 1)
  }
  for (const id of OPERATION_FIELD_IDS) {
    assert(seen.get(id) === 1, `field '${id}' must appear exactly once, saw ${seen.get(id) ?? 0}`)
  }
  assert(
    seen.size === OPERATION_FIELD_IDS.length,
    `registry has ${seen.size} distinct ids but ${OPERATION_FIELD_IDS.length} are declared`,
  )
  assert(
    OPERATION_FIELDS.length === OPERATION_FIELD_IDS.length,
    'no field may be rendered from more than one row',
  )
}

function testEveryFieldNamesADeclaredGroup() {
  const groupIds = new Set<string>(OPERATION_FIELD_GROUP_IDS)
  for (const field of OPERATION_FIELDS) {
    const group = field.group
    const groups = typeof group === 'function'
      ? ALL_KINDS.map((kind) => group(makeOperation({ kind })))
      : [group]
    for (const group of groups) {
      assert(groupIds.has(group), `field '${field.id}' names unknown group '${group}'`)
    }
  }
  const specIds = OPERATION_FIELD_GROUPS.map((group) => group.id)
  assert(
    specIds.length === new Set(specIds).size,
    'each group renders once, so the group order may not repeat an id',
  )
  for (const id of OPERATION_FIELD_GROUP_IDS) {
    assert(specIds.includes(id), `group '${id}' is declared but never rendered`)
  }
}

function testScallopHeightIsOnlyOfferedForBallEndmillSurfaceFinishing() {
  const operation = makeOperation({ kind: 'finish_surface' })
  const flatTool = defaultTool('mm', 1)
  const ballTool = { ...flatTool, type: 'ball_endmill' as const }
  const taperedBallTool = {
    ...flatTool,
    type: 'tapered_ball_endmill' as const,
    tipRadius: 0.5,
    taperAngle: 5,
    cuttingLength: 10,
  }
  const visible = (tool: typeof flatTool) => OPERATION_FIELD_GROUPS
    .flatMap((group) => operationFieldsForGroup(group.id, operation, tool))
    .map((field) => field.id)

  assert(!visible(flatTool).includes('scallopHeight'), 'a flat endmill must not offer scallop height')
  assert(visible(ballTool).includes('scallopHeight'), 'a ball endmill must offer scallop height')
  assert(visible(taperedBallTool).includes('scallopHeight'), 'a tapered ball endmill must offer scallop height')
  assert(
    operationFieldsForGroup('advanced', operation, ballTool).some((field) => field.id === 'stepdown'),
    'finish-surface stepdown must live in Advanced overrides',
  )
  assert(
    operationFieldsForGroup('advanced', operation, ballTool).some((field) => field.id === 'stepover'),
    'finish-surface stepover must live in Advanced overrides',
  )
  operation.pocketPattern = 'constant_scallop'
  assert(visible(ballTool).includes('scallopHeight'), 'constant scallop must expose its height')
  assert(!visible(ballTool).includes('stepdown'), 'constant scallop must not expose unused stepdown')
  assert(!visible(ballTool).includes('stepover'), 'constant scallop must not expose competing stepover')
  assert(operationFieldsForGroup('advanced', operation, ballTool).length === 0, 'constant scallop must have no advanced overrides')
  assert(visible(taperedBallTool).includes('scallopHeight'), 'constant scallop must expose its height for tapered ball')
  assert(!visible(taperedBallTool).includes('stepdown'), 'constant scallop must not expose stepdown for tapered ball')
  assert(!visible(taperedBallTool).includes('stepover'), 'constant scallop must not expose stepover for tapered ball')
  assert(operationFieldsForGroup('advanced', operation, taperedBallTool).length === 0, 'constant scallop must have no advanced overrides for tapered ball')
}

// #894: a set scallop height replaces the spacing overrides, so they hide;
// zero hands control back and they return. Flat endmills never use it.
function testScallopHeightHidesTheOverridesItReplaces() {
  const flatTool = defaultTool('mm', 1)
  const ballTool = { ...flatTool, type: 'ball_endmill' as const }
  const taperedBallTool = {
    ...flatTool,
    type: 'tapered_ball_endmill' as const,
    tipRadius: 0.5,
    taperAngle: 5,
    cuttingLength: 10,
  }
  const visible = (operation: Operation, tool: typeof flatTool) => OPERATION_FIELD_GROUPS
    .flatMap((group) => operationFieldsForGroup(group.id, operation, tool))
    .map((field) => field.id)

  const parallel = makeOperation({ kind: 'finish_surface', pass: 'finish', pocketPattern: 'parallel', finishScallopHeight: 0.01 })
  assert(!visible(parallel, ballTool).includes('stepover'), 'parallel with a scallop height must hide stepover')
  assert(!visible(parallel, taperedBallTool).includes('stepover'), 'parallel with a scallop height must hide stepover for tapered ball')
  assert(visible(parallel, ballTool).includes('stepdown'), 'parallel still steps its levels by stepdown')
  assert(visible(parallel, flatTool).includes('stepover'), 'a flat endmill ignores scallop height, so keeps stepover')
  assert(visible({ ...parallel, finishScallopHeight: 0 }, ballTool).includes('stepover'), 'zero scallop height brings stepover back')
  assert(visible({ ...parallel, finishScallopHeight: 0 }, taperedBallTool).includes('stepover'), 'zero scallop height brings stepover back for tapered ball')

  const waterline = makeOperation({ kind: 'finish_surface', pass: 'finish', pocketPattern: 'waterline', finishScallopHeight: 0.01 })
  for (const id of ['adaptiveSpacing', 'stepdown'] as const) {
    assert(!visible(waterline, ballTool).includes(id), `waterline with a scallop height must hide ${id}`)
    assert(!visible(waterline, taperedBallTool).includes(id), `waterline with a scallop height must hide ${id} for tapered ball`)
    assert(visible({ ...waterline, finishScallopHeight: 0 }, ballTool).includes(id), `zero scallop height brings ${id} back`)
    assert(visible({ ...waterline, finishScallopHeight: 0 }, taperedBallTool).includes(id), `zero scallop height brings ${id} back for tapered ball`)
    assert(visible({ ...waterline, finishScallopHeight: undefined }, ballTool).includes(id), `a legacy operation keeps ${id}`)
    assert(visible(waterline, flatTool).includes(id), `a flat endmill keeps ${id}`)
  }
  assert(visible(waterline, ballTool).includes('maxRings'), 'max rings still guards the ring loop, so stays')
  assert(visible(waterline, taperedBallTool).includes('maxRings'), 'max rings stays for tapered ball')
}

function testEveryFieldIsReachable() {
  const shapes = everyOperationShape()
  const tools = (['ball_endmill', 'flat_endmill'] as const).map((type) => ({ ...defaultTool('mm', 1), type }))
  for (const field of OPERATION_FIELDS) {
    assert(
      shapes.some((operation) => tools.some((tool) => field.appliesTo(operation, tool))),
      `field '${field.id}' applies to no operation shape — it can never render`,
    )
  }
}

function testEveryKindRendersAtLeastOneGroup() {
  for (const kind of ALL_KINDS) {
    const operation = makeOperation({ kind })
    const nonEmpty = OPERATION_FIELD_GROUPS.filter(
      (group) => operationFieldsForGroup(group.id, operation).length > 0,
    )
    assert(nonEmpty.length > 0, `operation kind '${kind}' renders no group at all`)
  }
}

/**
 * Golden render order for two representative kinds. This is the regression net
 * the registry exists to make possible: reordering the table, retagging a field
 * into another group, or dropping a row all show up here as a diff, instead of
 * silently moving a control in the panel.
 */
function testGoldenRenderOrder() {
  const visibleFor = (operation: Operation) => OPERATION_FIELD_GROUPS
    .flatMap((group) => operationFieldsForGroup(group.id, operation))
    .map((field) => field.id)

  const roughPocket = visibleFor(makeOperation({ kind: 'pocket', pass: 'rough', pocketPattern: 'offset' }))
  assert(
    roughPocket.join(',') === [
      'name', 'description', 'kind', 'pass', 'enabled',
      'target', 'targetSource', 'restMachining',
      'tool',
      'stepdown', 'stockToLeaveRadial', 'stockToLeaveAxial',
      'feed', 'plungeFeed', 'slotFeed', 'engagementMode', 'rpm',
      'pattern', 'cutDirection', 'machiningOrder', 'stepover',
      'entryStrategy', 'xyLeadStrategy',
      'roundOutsideCorners', 'roundLinkCorners', 'cornerRelief',
      'arcFitting',
    ].join(','),
    `rough pocket render order changed: ${roughPocket.join(',')}`,
  )

  const drilling = visibleFor(makeOperation({ kind: 'drilling', drillType: 'simple' }))
  assert(
    drilling.join(',') === [
      'name', 'description', 'kind', 'enabled',
      'target', 'targetSource',
      'tool',
      'feed', 'plungeFeed', 'rpm',
      'retractHeight',
      'drillType',
      'arcFitting',
    ].join(','),
    `drilling render order changed: ${drilling.join(',')}`,
  )
}

/**
 * The inversion the regrouping exists to fix: the parameters changed on every
 * material change were buried in "Advanced", while a G-code output detail set
 * once per machine sat always-visible above them.
 */
function testSpeedsAndFeedsSitAboveTheFold() {
  const groupOf = (id: OperationFieldId) => {
    const field = OPERATION_FIELDS.find((candidate) => candidate.id === id)
    assert(field, `'${id}' must be declared`)
    return OPERATION_FIELD_GROUPS.find((group) => group.id === field.group)
  }

  for (const id of ['feed', 'plungeFeed', 'slotFeed', 'rpm'] as const) {
    const group = groupOf(id)
    assert(group?.defaultOpen === true, `'${id}' must be visible without opening a section`)
  }
  assert(groupOf('arcFitting')?.defaultOpen === false, 'arc fitting is set once per machine, not per job')
}

function testGroupsWithNothingToShowDoNotRender() {
  const rendered = (operation: Operation) => OPERATION_FIELD_GROUPS
    .filter((group) => operationFieldsForGroup(group.id, operation).length > 0)
    .map((group) => group.id)

  const pocket = rendered(makeOperation({ kind: 'pocket' }))
  assert(!pocket.includes('drilling'), 'a pocket must not render an empty Drilling group')

  const drilling = rendered(makeOperation({ kind: 'drilling' }))
  assert(!drilling.includes('corners'), 'drilling has no corners to relieve')
  assert(!drilling.includes('strategy'), 'drilling has no 2D covering strategy')
  assert(!drilling.includes('depth'), 'drilling depth comes from the target circles, not this group')
  assert(drilling.includes('drilling'), 'a drilling operation renders its own group')
}

/**
 * The XY approach row is offered by kind, not by the pass flag that gates it in
 * a clearing operation — an edge route cuts nothing but wall contours, so every
 * one of its passes qualifies. The exception is trochoidal roughing, which
 * reaches the wall by widening orbits from its own helical entry and so has no
 * descent onto the wall for a lead to move: offering the row there would
 * advertise a setting that cannot change the program.
 */
function testXyLeadIsOfferedOnEdgeRoutesButNotTrochoidalOnes() {
  const field = OPERATION_FIELDS.find((entry) => entry.id === 'xyLeadStrategy')
  assert(field, 'xyLeadStrategy must be declared')

  for (const kind of ['edge_route_inside', 'edge_route_outside'] as const) {
    assert(field.appliesTo(makeOperation({ kind, pass: 'finish' })),
      `a finish ${kind} offers the XY approach`)
    assert(field.appliesTo(makeOperation({ kind, pass: 'rough', edgeStrategy: 'contour' })),
      `a contour-roughing ${kind} offers it too`)
    assert(!field.appliesTo(makeOperation({ kind, pass: 'rough', edgeStrategy: 'trochoidal' })),
      `a trochoidal ${kind} does not`)

    // Stock left on a ROUGHING pass means a finish pass comes back and machines
    // the mark away, so the generator emits no lead — and the row goes with it
    // rather than offering a setting that cannot change the program (#708).
    assert(!field.appliesTo(makeOperation({
      kind, pass: 'rough', edgeStrategy: 'contour', stockToLeaveRadial: 0.5,
    })), `a ${kind} roughing pass leaving stock does not offer it`)
    // A FINISH pass cuts the wall it leaves whatever the stock field says.
    assert(field.appliesTo(makeOperation({ kind, pass: 'finish', stockToLeaveRadial: 0.5 })),
      `but a finish ${kind} still does`)
  }

  // The same rule, same predicate, on the clearing kinds — a rough pocket that
  // leaves stock was offering it too.
  assert(field.appliesTo(makeOperation({ kind: 'pocket', pass: 'rough', pocketPattern: 'offset' })),
    'a rough pocket at zero stock offers the XY approach')
  assert(!field.appliesTo(makeOperation({
    kind: 'pocket', pass: 'rough', pocketPattern: 'offset', stockToLeaveRadial: 0.5,
  })), 'and stops offering it once stock is left')
}

function testTrochoidalPredicatesMatchTheEnginesOwn() {
  // A trochoidal path has no ramp; a stale 'ramp' must read back as a helix so
  // the panel never offers a mode the generator does not implement.
  const trochoidalEdge = makeOperation({
    kind: 'edge_route_outside',
    pass: 'rough',
    edgeStrategy: 'trochoidal',
    entryStrategy: 'ramp',
  })
  assert(resolvedEntryStrategy(trochoidalEdge) === 'helix', 'trochoidal ramp must resolve to helix')

  const contourPocket = makeOperation({ kind: 'pocket', entryStrategy: 'ramp' })
  assert(resolvedEntryStrategy(contourPocket) === 'ramp', 'a contour pocket keeps its ramp')

  const untouched = makeOperation({ kind: 'pocket' })
  assert(resolvedEntryStrategy(untouched) === 'plunge', 'an unset entry strategy is a plunge')
}

function testRampAngleRendersFromExactlyOnePlace() {
  // It serves both a ramping/helical entry and helical drilling. Those must be
  // disjoint, or the single row would have two positions again.
  const rampAngle = OPERATION_FIELDS.find((field) => field.id === 'entryRampAngle')
  assert(rampAngle, 'entryRampAngle must be declared')

  const helicalDrill = makeOperation({ kind: 'drilling', drillType: 'helical' })
  assert(rampAngle.appliesTo(helicalDrill), 'helical drilling shows the ramp angle')

  const simpleDrill = makeOperation({ kind: 'drilling', drillType: 'simple' })
  assert(!rampAngle.appliesTo(simpleDrill), 'simple drilling has no ramp angle')

  const helixPocket = makeOperation({ kind: 'pocket', entryStrategy: 'helix' })
  assert(rampAngle.appliesTo(helixPocket), 'a helical pocket entry shows the ramp angle')

  const continuousRoute = makeOperation({ kind: 'edge_route_outside', entryStrategy: 'continuous_ramp' })
  assert(rampAngle.appliesTo(continuousRoute), 'a continuous ramp shows its steepest angle')

  const plungePocket = makeOperation({ kind: 'pocket', entryStrategy: 'plunge' })
  assert(!rampAngle.appliesTo(plungePocket), 'a plunging pocket has no ramp angle')

  // Helix diameter deliberately stays off helical drilling (issue #412).
  const helixDiameter = OPERATION_FIELDS.find((field) => field.id === 'entryHelixDiameter')
  assert(helixDiameter, 'entryHelixDiameter must be declared')
  assert(!helixDiameter.appliesTo(helicalDrill), 'helical drilling bores to the circle, not a percentage')
  assert(!helixDiameter.appliesTo(continuousRoute), 'a continuous ramp has no helix')
}

function testContinuousRampIsOfferedOnRoughEdgeRoutesOnly() {
  // Anywhere else a stored value is shown, and cut, as Ramp (issue #1612).
  for (const operation of everyOperationShape()) {
    const edge = operation.kind === 'edge_route_inside' || operation.kind === 'edge_route_outside'
    const expected = edge && operation.pass === 'rough' && operation.edgeStrategy !== 'trochoidal'
    assert(supportsContinuousRamp(operation) === expected, `${operation.kind} ${operation.pass} ${operation.edgeStrategy}`)
    if (operation.entryStrategy === 'continuous_ramp' && !expected) {
      assert(resolvedEntryStrategy(operation) !== 'continuous_ramp', `${operation.kind} ${operation.pass} must not read it back`)
    }
  }
  const rest = makeOperation({
    kind: 'edge_route_inside', entryStrategy: 'continuous_ramp', chainLink: { role: 'rest', rootId: 'root' },
  })
  assert(!supportsContinuousRamp(rest) && resolvedEntryStrategy(rest) === 'ramp', 'a Rest pass reads it as Ramp')
}

function testStockToLeaveFollowsTheSurfacePattern() {
  const radial = OPERATION_FIELDS.find((field) => field.id === 'stockToLeaveRadial')
  const axial = OPERATION_FIELDS.find((field) => field.id === 'stockToLeaveAxial')
  assert(radial && axial, 'both stock-to-leave fields must be declared')

  const waterline = makeOperation({ kind: 'finish_surface', pocketPattern: 'waterline' })
  assert(radial.appliesTo(waterline), 'waterline rings are walls, so radial stock applies')

  const parallelFinish = makeOperation({ kind: 'finish_surface', pocketPattern: 'parallel' })
  assert(!radial.appliesTo(parallelFinish), 'a parallel surface finish has only a floor')
  assert(axial.appliesTo(parallelFinish), 'axial stock applies to every surface finish')

  for (const kind of ['follow_line', 'v_carve', 'v_carve_medial', 'drilling'] as const) {
    const operation = makeOperation({ kind })
    assert(!radial.appliesTo(operation), `'${kind}' leaves no radial stock`)
    assert(!axial.appliesTo(operation), `'${kind}' leaves no axial stock`)
  }
}

/**
 * #1112 decision 8.16: the radial-wall note belongs to an Around pocket. It
 * must not leak onto a Top or Bottom pocket, whose walls are ordinary upright
 * walls, and a rotary operation keeps its own cross-section picture.
 */
function testStockRadialReferenceFollowsTheFace() {
  const pocket = makeOperation({ kind: 'pocket' })
  assert(stockRadialRefVariant(pocket, 'around') === 'around', 'an Around pocket gets the radial-wall note')
  assert(stockRadialRefVariant(pocket, 'top') === undefined, 'a Top pocket gets the plain wall picture')
  assert(stockRadialRefVariant(pocket, 'bottom') === undefined, 'a Bottom pocket gets the plain wall picture')

  const rotaryRough = makeOperation({ kind: 'rotary_rough' })
  assert(stockRadialRefVariant(rotaryRough, 'around') === 'rotary', 'a rotary operation keeps the cross-section picture')
}

function testRoundLinkCornersFollowsTheGeneratorsOwnLinking() {
  const field = OPERATION_FIELDS.find((candidate) => candidate.id === 'roundLinkCorners')
  assert(field, 'roundLinkCorners must be declared')

  assert(
    field.appliesTo(makeOperation({ kind: 'pocket', pocketPattern: 'offset' })),
    'offset pockets link ring to ring',
  )
  assert(
    !field.appliesTo(makeOperation({ kind: 'pocket', pocketPattern: 'parallel' })),
    'parallel pockets have no ring-to-ring link',
  )
  // Cleanup S-links its seed-circle path and its floor rings (issue #621).
  assert(
    field.appliesTo(makeOperation({ kind: 'finish_surface_cleanup', pocketPattern: 'seeded_offset' })),
    'seeded cleanup links its seed circles, so the control applies',
  )
  assert(
    field.appliesTo(makeOperation({ kind: 'finish_surface_cleanup', pocketPattern: 'offset' })),
    'cleanup floor rings are linked (issue #621), so the control applies',
  )
}

/**
 * The panel's exposed clearing controls must equal CLEARING_CONTROL_SUPPORT's
 * declaration (issue #616). Two directions:
 *
 *   - equality on the canonical shape of every kind whose row clears: a
 *     control wired to one kind and forgotten on another fails here;
 *   - no shape may ever expose a control the kind's row does not declare,
 *     except the deliberate edge-route inline half (#616): the routes are not
 *     clearing kinds, but they keep sharing rounding, relief and order.
 */
function testClearingControlsMatchTheDeclaration() {
  const controls = [
    'slotFeed',
    'engagementMode',
    'roundOutsideCorners',
    'cleanWallCorners',
    'cornerRelief',
    'machiningOrder',
  ] as const
  const fieldOf = new Map<string, (typeof OPERATION_FIELDS)[number]>()
  for (const id of controls) {
    const field = OPERATION_FIELDS.find((candidate) => candidate.id === id)
    assert(field, `'${id}' must be declared`)
    fieldOf.set(id, field)
  }

  // Every secondary gate satisfied: rough pass (feed reduction), an offset
  // pattern and rounding on (wall-corner cleanup). On this shape the panel's
  // exposed set is exactly the declared one, for every clearing kind.
  const canonicalShape = (kind: OperationKind): Operation => makeOperation({
    kind,
    pass: 'rough',
    finishFloor: true,
    pocketPattern: 'offset',
    roundOutsideCorners: true,
  })
  const exposedOn = (operation: Operation) => controls.filter((control) => fieldOf.get(control)!.appliesTo(operation))

  for (const kind of ALL_KINDS) {
    if (!CLEARING_CONTROL_SUPPORT[kind].clears) continue
    const shown = exposedOn(canonicalShape(kind))
    const declared = controls.filter((control) => clearingControlApplies(kind, control))
    assert(
      shown.join(',') === declared.join(','),
      `${kind}: the panel exposes [${shown.join(',')}] but the declaration says [${declared.join(',')}]`,
    )
  }

  for (const shape of everyOperationShape()) {
    for (const control of controls) {
      if (clearingControlApplies(shape.kind, control)) continue
      const edgeRouteHalf = (shape.kind === 'edge_route_inside' || shape.kind === 'edge_route_outside')
        && (control === 'roundOutsideCorners' || control === 'cornerRelief' || control === 'machiningOrder')
      assert(
        edgeRouteHalf || !fieldOf.get(control)!.appliesTo(shape),
        `${shape.kind} exposes '${control}' but its declaration row does not apply it`,
      )
    }
  }
}

function testMovesBetweenCutsShowsWhereItApplies() {
  const field = OPERATION_FIELDS.find((candidate) => candidate.id === 'movesBetweenCuts')
  assert(field, "'movesBetweenCuts' must be declared")
  const flat = { ...defaultTool('mm', 1), type: 'flat_endmill' as const }
  for (const kind of ['pocket', 'edge_route_inside', 'edge_route_outside', 'rough_surface', 'finish_surface_cleanup'] as const) {
    assert(field.appliesTo(makeOperation({ kind }), flat), `${kind} must offer Moves between cuts`)
    assert(!field.appliesTo(makeOperation({ kind }), { ...flat, type: 'ball_endmill' }), `${kind} must hide it for a ball cutter`)
  }
  assert(field.appliesTo(makeOperation({ kind: 'v_carve_medial' }), { ...flat, type: 'v_bit' }), 'a medial V-carve must offer it')
  for (const pocketPattern of ['waterline', 'parallel', 'constant_scallop'] as const) {
    assert(field.appliesTo(makeOperation({ kind: 'finish_surface', pocketPattern }), { ...flat, type: 'ball_endmill' }), `a ${pocketPattern} finish must offer it`)
  }
}

function testDrillingHidesTheTwoDimensionalStrategyFields() {
  const drilling = makeOperation({ kind: 'drilling' })
  for (const id of ['stepdown', 'stepover', 'cutDirection', 'machiningOrder', 'pattern'] as const) {
    const field = OPERATION_FIELDS.find((candidate) => candidate.id === id)
    assert(field, `'${id}' must be declared`)
    assert(!field.appliesTo(drilling), `drilling must not offer '${id}'`)
  }
}

/**
 * Passes — along or around the bar — is a rotary strategy choice (#1045 slice
 * B). It belongs to Strategy because it decides how the cutter covers the
 * material, and it is offered by exactly the two rotary kinds the generator
 * reads it for; a non-rotary operation that showed the row would offer a
 * setting nothing consumes.
 */
function testRotaryPassesIsARotaryStrategyField() {
  const field = OPERATION_FIELDS.find((candidate) => candidate.id === 'rotaryPassDirection')
  assert(field, 'rotaryPassDirection must be declared')
  assert(field.group === 'strategy', 'the Passes row belongs to the Strategy group')

  for (const kind of ['rotary_rough', 'rotary_finish'] as const) {
    assert(field.appliesTo(makeOperation({ kind })), `${kind} offers the Passes choice`)
    assert(
      operationFieldsForGroup('strategy', makeOperation({ kind })).some((entry) => entry.id === 'rotaryPassDirection'),
      `${kind} renders Passes inside Strategy`,
    )
  }
  for (const kind of ALL_KINDS) {
    if (kind === 'rotary_rough' || kind === 'rotary_finish') continue
    assert(!field.appliesTo(makeOperation({ kind })), `${kind} must not offer the rotary Passes choice`)
    assert(
      !operationFieldsForGroup('strategy', makeOperation({ kind })).some((entry) => entry.id === 'rotaryPassDirection'),
      `${kind} must not render Passes inside Strategy`,
    )
  }
}

/**
 * The description field (issue #1102, proposal 10): an empty note is a compact
 * link until it is clicked, while a stored note always renders the textarea —
 * someone who wrote one is editing it, not adding it.
 */
function testEmptyNoteStartsAsALink() {
  assert(!operationNoteShowsTextarea(false, ''), 'an empty note starts collapsed')
  assert(operationNoteShowsTextarea(true, ''), 'revealing an empty note shows the textarea')
  assert(operationNoteShowsTextarea(false, 'cast finish'), 'a stored note always shows the textarea')
  assert(operationNoteShowsTextarea(true, 'cast finish'), 'and stays shown while editing')
  assert(!operationNoteShowsTextarea(false, '   '), 'a whitespace-only note is still empty')
}

testEveryDeclaredIdHasExactlyOneRow()
testEveryFieldNamesADeclaredGroup()
testEveryFieldIsReachable()
testEveryKindRendersAtLeastOneGroup()
testScallopHeightIsOnlyOfferedForBallEndmillSurfaceFinishing()
testGoldenRenderOrder()
testSpeedsAndFeedsSitAboveTheFold()
testGroupsWithNothingToShowDoNotRender()
testXyLeadIsOfferedOnEdgeRoutesButNotTrochoidalOnes()
testTrochoidalPredicatesMatchTheEnginesOwn()
testRampAngleRendersFromExactlyOnePlace()
testContinuousRampIsOfferedOnRoughEdgeRoutesOnly()
testStockToLeaveFollowsTheSurfacePattern()
testStockRadialReferenceFollowsTheFace()
testRoundLinkCornersFollowsTheGeneratorsOwnLinking()
testMovesBetweenCutsShowsWhereItApplies()
testDrillingHidesTheTwoDimensionalStrategyFields()
testRotaryPassesIsARotaryStrategyField()
testClearingControlsMatchTheDeclaration()
testScallopHeightHidesTheOverridesItReplaces()
testEmptyNoteStartsAsALink()

for (const kind of ['rough_surface', 'finish_surface', 'finish_surface_cleanup', 'edge_route_outside', 'edge_route_inside'] as const) {
  const fields = operationFieldsForGroup('target', makeOperation({ kind }))
  assert(fields.filter(f => f.id === 'tabs').length === 1, kind + ' offers a single outline tab action')
}

// Rest passes are offered where `isRestSource` can start a chain (#1580).
for (const kind of ALL_KINDS) {
  const operation = makeOperation({ kind })
  const offered = operationFieldsForGroup('target', operation).some((field) => field.id === 'restMachining')
  assert(offered === isRestSource(operation), `${kind} ${offered ? 'offers' : 'hides'} rest machining`)
}
for (const kind of ['rough_surface', 'finish_surface'] as const) assert(isRestSource(makeOperation({ kind })), `${kind} can start a rest chain`)

// followModelSurface appears in Strategy on rough_surface for Offset and Parallel only.
for (const pattern of ['offset', 'parallel'] as const) {
  const fields = operationFieldsForGroup('strategy', makeOperation({ kind: 'rough_surface', pocketPattern: pattern }))
  assert(fields.some((f) => f.id === 'followModelSurface'), `rough_surface ${pattern} offers followModelSurface`)
}
for (const pattern of ['seeded_offset', 'trochoidal'] as const) {
  assert(
    !operationFieldsForGroup('strategy', makeOperation({ kind: 'rough_surface', pocketPattern: pattern }))
      .some((f) => f.id === 'followModelSurface'),
    `rough_surface ${pattern} hides followModelSurface`,
  )
}
for (const kind of ALL_KINDS) {
  if (kind === 'rough_surface') continue
  assert(
    !operationFieldsForGroup('strategy', makeOperation({ kind })).some((f) => f.id === 'followModelSurface'),
    `${kind} must not offer followModelSurface`,
  )
}

// Settings matrix when followModelSurface is enabled (#1486):
const visibleAll = (operation: Operation) => OPERATION_FIELD_GROUPS
  .flatMap((group) => operationFieldsForGroup(group.id, operation))
  .map((f) => f.id)
for (const pattern of ['offset', 'parallel'] as const) {
  const followIds = visibleAll(makeOperation({
    kind: 'rough_surface',
    pass: 'rough',
    pocketPattern: pattern,
    followModelSurface: true,
    stockToLeaveRadial: 0,
    roundOutsideCorners: true,
    entryStrategy: 'ramp',
  }))
  assert(!followIds.includes('xyLeadStrategy'), `follow ${pattern} hides xyLeadStrategy`)
  assert(!followIds.includes('roundLinkCorners'), `follow ${pattern} hides roundLinkCorners`)
  assert(!followIds.includes('cleanWallCorners'), `follow ${pattern} hides cleanWallCorners`)
  assert(followIds.includes('entryStrategy') && followIds.includes('entryRampAngle'), `follow ${pattern} keeps ramp entry`)
  assert(followIds.includes('slotFeed') && followIds.includes('engagementMode'), `follow ${pattern} keeps feed reduction`)
  if (pattern === 'parallel') {
    assert(!followIds.includes('roundOutsideCorners'), 'follow parallel hides roundOutsideCorners')
    assert(followIds.includes('rasterAngle'), 'follow parallel keeps rasterAngle')
  } else {
    assert(followIds.includes('roundOutsideCorners'), `follow ${pattern} keeps roundOutsideCorners`)
  }
}
// A saved followModelSurface: true has no effect when pattern is switched to seeded_offset.
const seededStoredIds = visibleAll(makeOperation({
  kind: 'rough_surface',
  pass: 'rough',
  pocketPattern: 'seeded_offset',
  followModelSurface: true,
  stockToLeaveRadial: 0,
  roundOutsideCorners: true,
  entryStrategy: 'ramp',
}))
assert(!seededStoredIds.includes('followModelSurface'), 'seeded_offset hides followModelSurface even when saved true')
assert(seededStoredIds.includes('xyLeadStrategy'), 'seeded_offset keeps xyLeadStrategy when followModelSurface is saved true')
assert(seededStoredIds.includes('roundLinkCorners'), 'seeded_offset keeps roundLinkCorners when followModelSurface is saved true')
assert(seededStoredIds.includes('cleanWallCorners'), 'seeded_offset keeps cleanWallCorners when followModelSurface is saved true')

console.log('operationFields tests passed')

/** A collapsed group sums itself up with a setting it shows, or with nothing (#1455). */
const summaryField = (group: Parameters<typeof operationFieldsForGroup>[0], patch: Parameters<typeof makeOperation>[0]) =>
  operationGroupSummaryField(group, operationFieldsForGroup(group, makeOperation(patch)))
for (const [group, patch, expected] of [
  ['depth', { kind: 'pocket' }, 'stepdown'],
  ['depth', { kind: 'follow_line' }, 'stepdown'],
  ['depth', { kind: 'v_carve' }, 'maxCarveDepth'],
  ['depth', { kind: 'edge_route_inside', pass: 'finish' }, undefined],
  ['depth', { kind: 'finish_surface' }, undefined],
  ['feeds', { kind: 'pocket' }, 'rpm'],
  ['feeds', { kind: 'plasma_profile' }, 'feed'],
  ['strategy', { kind: 'edge_route_inside', pass: 'rough' }, 'edgeStrategy'],
  ['strategy', { kind: 'edge_route_inside', pass: 'finish' }, undefined],
  ['strategy', { kind: 'rotary_rough' }, 'rotaryPassDirection'],
  ['entry', { kind: 'pocket' }, 'entryStrategy'],
  ['entry', { kind: 'drilling' }, undefined],
  ['drilling', { kind: 'drilling' }, 'drillType'],
  ['output', { kind: 'pocket' }, undefined],
] as const) {
  const actual = summaryField(group, patch)
  assert(actual === expected, `${patch.kind} ${group} summary is ${expected}, got ${actual}`)
}
