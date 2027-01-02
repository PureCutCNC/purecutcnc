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
 * Declared field order and grouping for the CAM operation properties panel
 * (issue #559).
 *
 * Before this table, a control's vertical position was an accident of which
 * `if (kind === …)` branch its JSX happened to be written into, so the same
 * field could render from two places at two different positions, and a new
 * field landed wherever the diff was smallest.
 *
 * Here, position is a property of the field: `OPERATION_FIELDS` is one ordered
 * list, `OPERATION_FIELD_GROUPS` is the order the groups render in, and
 * `CAMPanel` walks them. Adding a control means adding a row here — which
 * *requires* naming its group — and supplying the matching renderer, which the
 * `Record<OperationFieldId, …>` in `CAMPanel` makes a compile-time obligation.
 *
 * This is deliberately not merged into `operationParamRefData.ts`: that table is
 * keyed by reference-diagram kind, and the mapping to fields is one-to-many
 * (`maxDepth` serves both carve-depth fields, `entryRampAngle` serves both the
 * entry and the helical-drilling angle). Field id is the primary key here, and
 * each row carries its `paramRef` so a field's group, order and help icon still
 * live in a single row.
 *
 * Everything in this module is pure — no React, no store — so the ordering and
 * applicability rules are unit-testable on their own (`operationFields.test.ts`).
 */

import { TOOL_PRESET_FIELDS, type ToolCuttingSettings, type ToolPresetField } from '../../toolPresets'
import { convertToolPresetUnits } from '../../utils/units'
import type { camEn } from '../../i18n/locales/en/cam'
import type { Operation, OperationKind, SetupFace, Tool } from '../../types/project'
import { isRotaryOperationKind, isTrochoidalCarve, isTrochoidalEdgeRoughing, isTrochoidalPocket } from '../../types/project'
import { canStayDown, clearingControlApplies, type ClearingControl } from '../../engine/toolpaths/clearingControls'
import { takesPocketPattern, usesTangentLinks } from '../../engine/toolpaths/pocketPatterns'
import { roughingRingIsTheFinishedWall } from '../../engine/toolpaths/xyLead'
import { hasConfiguredFinishScallopHeight } from '../../engine/toolpaths/scallopHeight'
import {
  isTrochoidalOperation,
  resolvedEntryStrategy,
  supportsContinuousRamp,
  supportsEntryStrategy,
} from '../../engine/toolpaths/entry'
import { isFollowSurfaceRough, supportsFollowSurfaceRough } from '../../engine/toolpaths/roughSurfaceFollow'
import type { OperationParamRefKind } from './operationParamRefData'

// ── Shared operation predicates ────────────────────────────────────
//
// These are the single spelling of each visibility rule. CAMPanel imports them
// rather than re-deriving them inline, so the registry's applicability and the
// renderer's own conditionals can never drift apart.

/** Stepdown is meaningless where depth is not stepped (V-carve, drilling) or
 *  where the pass cuts full depth in one go (finish edge routes). */
export function showStepdown(operation: Operation): boolean {
  if (
    operation.kind === 'rotary_finish'
    || operation.kind === 'plasma_profile'
    || operation.kind === 'v_carve'
    || operation.kind === 'v_carve_medial'
    || operation.kind === 'drilling'
    || operation.kind === 'finish_surface_cleanup'
    || (operation.kind === 'finish_surface' && operation.pocketPattern === 'constant_scallop')
  ) {
    return false
  }

  if ((operation.kind === 'edge_route_inside' || operation.kind === 'edge_route_outside') && operation.pass === 'finish') {
    return false
  }

  return true
}

/** An edge route on its roughing pass — the only pass that offers a strategy. */
export function isRoughEdgeRoute(operation: Operation): boolean {
  return operation.pass === 'rough'
    && (operation.kind === 'edge_route_inside' || operation.kind === 'edge_route_outside')
}

/** Either flavour of edge route. Not a clearing kind, but it shares pocket's
 *  rounding/relief/order controls; that inline half is deliberate (#616) —
 *  edge routes sit outside #614's scope, so CLEARING_CONTROL_SUPPORT does not
 *  classify them and each predicate keeps this boundary check beside the
 *  table lookup. */
function isEdgeRouteKind(kind: OperationKind): boolean {
  return kind === 'edge_route_inside' || kind === 'edge_route_outside'
}

// Which operations offer a Z entry strategy, and what it resolves to, live in
// `entry.ts` beside the policy they gate: the panel, the operation booklet and
// the generators all ask, and a copy per surface is how a panel ends up
// offering a setting the generator ignores. Edge routes joined the list in
// #708, when `edge.ts` stopped carrying its own copy of pocket's motion layer.
export { isFollowSurfaceRough, isTrochoidalOperation, resolvedEntryStrategy, supportsContinuousRamp, supportsEntryStrategy, supportsFollowSurfaceRough }

/** Countersink drilling derives its depth from a mouth diameter and a V-bit. */
export function isCountersinkDrill(operation: Operation): boolean {
  return operation.kind === 'drilling' && operation.drillType === 'countersink'
}

/** Waterline finishing is the only pattern with adaptive ring refinement. */
function isWaterlineFinish(operation: Operation): boolean {
  return operation.kind === 'finish_surface' && operation.pocketPattern === 'waterline'
}

/** A ball-endmill finish with a scallop height spaces its passes from that
 *  height, so the spacing overrides it replaces are hidden rather than shown
 *  with values the generator ignores (#894). Zero hands control back. */
function scallopHeightReplacesSpacing(operation: Operation, tool?: Tool | null): boolean {
  return operation.kind === 'finish_surface'
    && (tool?.type === 'ball_endmill' || tool?.type === 'tapered_ball_endmill')
    && hasConfiguredFinishScallopHeight(operation)
}

/** Feed reduction applies wherever the cutter can end up fully engaged.
 *  Each control reads its own CLEARING_CONTROL_SUPPORT cell (#616); this
 *  pass/floor half is where full engagement can actually happen. One shared
 *  cell for both rows would let #619 flip slotFeed and silently drag
 *  engagementMode along with it. */
function feedReductionApplies(operation: Operation, control: ClearingControl): boolean {
  return clearingControlApplies(operation.kind, control)
    && (operation.pass === 'rough' || (operation.pass === 'finish' && operation.finishFloor))
}

/** Wall/floor finishing switches, offered by the passes that can skip either. */
function offersFinishSurfaces(operation: Operation): boolean {
  return ((operation.kind === 'pocket' || operation.kind === 'surface_clean') && operation.pass === 'finish')
    || operation.kind === 'finish_surface_cleanup'
}

/** Kinds whose depth is fully described by a carve depth, so no stock is left. */
function leavesStock(operation: Operation): boolean {
  return operation.kind !== 'follow_line'
    && operation.kind !== 'v_carve'
    && operation.kind !== 'v_carve_medial'
    && operation.kind !== 'drilling'
}

/**
 * Which stock-to-leave reference picture a row shows (#1112 decisions 7.10,
 * 8.16). A rotary operation clears the bar's circumference, so its leave is
 * drawn across a radial cross-section. Any other operation on the Around sheet
 * keeps the pocket-wall picture — its walls are the pocket's — but the picture
 * carries the "walls are radial" note, because a wrapped pocket's walls run
 * toward the axis rather than standing up from the sheet. A Top or Bottom
 * pocket gets neither: its walls are ordinary upright walls.
 */
export function stockRadialRefVariant(
  operation: Pick<Operation, 'kind'>,
  face: SetupFace,
): 'rotary' | 'around' | undefined {
  if (isRotaryOperationKind(operation.kind)) return 'rotary'
  return face === 'around' ? 'around' : undefined
}

// ── Groups ─────────────────────────────────────────────────────────

export const OPERATION_FIELD_GROUP_IDS = [
  'identity',
  'target',
  'tool',
  'depth',
  'feeds',
  'strategy',
  'advanced',
  'entry',
  'corners',
  'drilling',
  'output',
] as const

export type OperationFieldGroupId = typeof OPERATION_FIELD_GROUP_IDS[number]

export interface OperationFieldGroup {
  id: OperationFieldGroupId
  /** Section heading. */
  titleKey: keyof typeof camEn
  /** Persisted open/collapsed key. */
  storageKey: string
  /** Whether the group starts open the first time it is seen. */
  defaultOpen: boolean
}

/**
 * Groups render in this order. A group with no applicable field is skipped.
 *
 * Each group answers one question, and the open/collapsed line is "do you set
 * this when starting a job" versus "do you tune this occasionally". That is what
 * puts speeds and feeds above the fold and arc fitting below it — the previous
 * single "Advanced" section had it exactly backwards, burying `feed`,
 * `plungeFeed` and `rpm` (changed on every material change) while leaving
 * `arcFitting` (a G-code output detail set once per machine) always visible.
 */
export const OPERATION_FIELD_GROUPS: readonly OperationFieldGroup[] = [
  { id: 'identity', titleKey: 'cam.operation.group.identity', storageKey: 'cam-op-identity', defaultOpen: true },
  { id: 'target', titleKey: 'cam.operation.group.target', storageKey: 'cam-op-target', defaultOpen: true },
  { id: 'tool', titleKey: 'cam.operation.group.tool', storageKey: 'cam-op-tool', defaultOpen: true },
  { id: 'depth', titleKey: 'cam.operation.group.depth', storageKey: 'cam-op-depth', defaultOpen: true },
  { id: 'feeds', titleKey: 'cam.operation.group.feeds', storageKey: 'cam-op-feeds', defaultOpen: true },
  { id: 'strategy', titleKey: 'cam.operation.group.strategy', storageKey: 'cam-op-strategy', defaultOpen: false },
  { id: 'advanced', titleKey: 'cam.operation.group.advanced', storageKey: 'cam-op-advanced', defaultOpen: false },
  { id: 'entry', titleKey: 'cam.operation.group.entry', storageKey: 'cam-op-entry', defaultOpen: false },
  { id: 'corners', titleKey: 'cam.operation.group.corners', storageKey: 'cam-op-corners', defaultOpen: false },
  // Drilling applies to one kind, so when it renders at all it is the point of
  // the operation — it opens rather than hiding its own reason for existing.
  { id: 'drilling', titleKey: 'cam.operation.group.drilling', storageKey: 'cam-op-drilling', defaultOpen: true },
  { id: 'output', titleKey: 'cam.operation.group.output', storageKey: 'cam-op-output', defaultOpen: false },
]

// ── Fields ─────────────────────────────────────────────────────────

export const OPERATION_FIELD_IDS = [
  // Identity — what this operation is.
  'name',
  'description',
  'kind',
  'pass',
  'enabled',
  // What it cuts.
  'target',
  'targetSource',
  'restMachining',
  'tabs',
  // Tool.
  'tool',
  // Depth.
  'carveDepth',
  'maxCarveDepth',
  'stepdown',
  'finishWalls',
  'finishFloor',
  'stockToLeaveRadial',
  'stockToLeaveAxial',
  'verticalOvercut',
  'rotaryChuckSupport',
  'rotaryTailSupport',
  // Rotary strategy, listed beside the rotary depth rows because the Passes
  // choice belongs to the same family (#1045 slice B).
  'rotaryPassDirection',
  'rotaryContinuousHelix',
  // Speeds & feeds.
  'feed',
  'plungeFeed',
  'slotFeed',
  'engagementMode',
  'rpm',
  // Strategy.
  'pattern',
  'rasterAngle',
  'cutDirection',
  'machiningOrder',
  'movesBetweenCuts',
  'edgeStrategy',
  'carveStrategy',
  'trochoidalCutWidth',
  'trochoidalAdvance',
  'trochoidalCarveChannel',
  'scallopHeight',
  'stepover',
  'followModelSurface',
  'slopeFilter',
  'adaptiveRefinement',
  'adaptiveSpacing',
  'maxRings',
  // Entry & retract.
  'entryStrategy',
  'entryRampAngle',
  'entryHelixDiameter',
  'xyLeadStrategy',
  'retractHeight',
  // Corners.
  'roundOutsideCorners',
  'roundLinkCorners',
  'cleanWallCorners',
  'cornerRelief',
  // Drilling.
  'drillType',
  'peckDepth',
  'dwellTime',
  'countersinkDiameter',
  'countersinkDepth',
  // Output.
  'arcFitting',
] as const

export type OperationFieldId = typeof OPERATION_FIELD_IDS[number]

export interface OperationFieldSpec {
  id: OperationFieldId
  group: OperationFieldGroupId | ((operation: Operation) => OperationFieldGroupId)
  /** Reference-diagram kind rendered in the row's icon rail, when it has one. */
  paramRef?: OperationParamRefKind
  /** Whether the field is offered for this operation. Pure. */
  appliesTo: (operation: Operation, tool?: Tool | null) => boolean
}

const always = () => true

/**
 * Every control in the operation panel, in render order.
 *
 * Ordering within a group is this array's order; ordering across groups is
 * `OPERATION_FIELD_GROUPS`. A field appears exactly once, so switching operation
 * kind can no longer move a control the user was just editing.
 */
export const OPERATION_FIELDS: readonly OperationFieldSpec[] = [
  // ── Identity — what this operation is.
  { id: 'name', group: 'identity', appliesTo: always },
  { id: 'description', group: 'identity', appliesTo: always },
  { id: 'kind', group: 'identity', appliesTo: always },
  {
    id: 'pass',
    group: 'identity',
    // Kinds with a single meaningful pass do not offer the choice.
    appliesTo: (operation) => operation.kind !== 'v_carve'
      && operation.kind !== 'v_carve_medial'
      && operation.kind !== 'drilling'
      && operation.kind !== 'rough_surface'
      && operation.kind !== 'finish_surface'
      && operation.kind !== 'finish_surface_cleanup',
  },
  { id: 'enabled', group: 'identity', appliesTo: always },
  // ── What it cuts.
  { id: 'target', group: 'target', appliesTo: always },
  { id: 'targetSource', group: 'target', appliesTo: always },
  {
    id: 'restMachining',
    group: 'target',
    appliesTo: (operation) => operation.kind === 'pocket'
      || operation.kind === 'edge_route_inside'
      || operation.kind === 'edge_route_outside'
      || operation.kind === 'rough_surface'
      || operation.kind === 'finish_surface',
  },
  {
    id: 'tabs',
    group: 'target',
    appliesTo: (operation) => operation.kind === 'edge_route_inside' || operation.kind === 'edge_route_outside'
      || ['rough_surface', 'finish_surface', 'finish_surface_cleanup'].includes(operation.kind),
  },
  // ── Tool.
  { id: 'tool', group: 'tool', appliesTo: always },
  // ── Depth.
  {
    id: 'carveDepth',
    group: 'depth',
    paramRef: 'maxDepth',
    appliesTo: (operation) => operation.kind === 'follow_line',
  },
  {
    id: 'maxCarveDepth',
    group: 'depth',
    paramRef: 'maxDepth',
    appliesTo: (operation) => operation.kind === 'v_carve' || operation.kind === 'v_carve_medial',
  },
  {
    id: 'stepdown',
    group: (operation) => operation.kind === 'finish_surface' ? 'advanced' : 'depth',
    paramRef: 'stepdown',
    // Waterline derives its Z step from the scallop height; parallel still
    // steps its levels by this value.
    appliesTo: (operation, tool) => showStepdown(operation)
      && !(isWaterlineFinish(operation) && scallopHeightReplacesSpacing(operation, tool)),
  },
  { id: 'finishWalls', group: 'depth', paramRef: 'finishWalls', appliesTo: offersFinishSurfaces },
  { id: 'finishFloor', group: 'depth', paramRef: 'finishFloor', appliesTo: offersFinishSurfaces },
  {
    id: 'stockToLeaveRadial',
    group: 'depth',
    paramRef: 'stockRadial',
    // Surface finishing leaves radial stock only on the waterline pattern, where
    // the rings are walls; the parallel pattern only has a floor.
    appliesTo: (operation) => leavesStock(operation)
      && (operation.kind !== 'finish_surface' || isWaterlineFinish(operation)),
  },
  { id: 'stockToLeaveAxial', group: 'depth', paramRef: 'stockAxial', appliesTo: leavesStock },
  // Bounded spoilboard overcut of the final bottom cut (issue #834): both
  // Edge Route kinds and nothing else, matching what normalisation keeps.
  { id: 'verticalOvercut', group: 'depth', appliesTo: (operation) => isEdgeRouteKind(operation.kind) },
  { id: 'rotaryChuckSupport', group: 'depth', appliesTo: (operation) => isRotaryOperationKind(operation.kind) },
  { id: 'rotaryTailSupport', group: 'depth', appliesTo: (operation) => isRotaryOperationKind(operation.kind) },
  {
    // Along vs around the bar (#1045 slice B). Missing reads as `'along'`, the
    // motion every saved rotary operation was cut with, so the row shows that
    // value without writing the field onto the operation.
    id: 'rotaryPassDirection',
    group: 'strategy',
    appliesTo: (operation) => isRotaryOperationKind(operation.kind),
  },
  {
    // #1237: only an around pass cuts rings a helix can replace. Missing reads
    // as off, so the row shows that without writing the field.
    id: 'rotaryContinuousHelix',
    group: 'strategy',
    appliesTo: (operation) => isRotaryOperationKind(operation.kind) && operation.rotaryPassDirection === 'around',
  },
  // ── Speeds & feeds — the numbers that change with the material. Slot feed and
  //   its engagement mode stay adjacent: the mode governs how the reduction
  //   above it is applied, so splitting them reads as two unrelated settings.
  { id: 'feed', group: 'feeds', paramRef: 'feed', appliesTo: always },
  { id: 'plungeFeed', group: 'feeds', paramRef: 'plungeFeed', appliesTo: always },
  { id: 'slotFeed', group: 'feeds', paramRef: 'slotFeed', appliesTo: (operation) => feedReductionApplies(operation, 'slotFeed') },
  { id: 'engagementMode', group: 'feeds', paramRef: 'engagementMode', appliesTo: (operation) => feedReductionApplies(operation, 'engagementMode') },
  { id: 'rpm', group: 'feeds', paramRef: 'rpm', appliesTo: always },
  // ── Strategy — how the cutter covers the material.
  {
    id: 'pattern',
    group: 'strategy',
    paramRef: 'pattern',
    // One row; which patterns it offers is `OPERATION_PATTERN_SUPPORT`'s call
    // (issue #609), so the row and the options can no longer disagree.
    appliesTo: (operation) => takesPocketPattern(operation.kind),
  },
  {
    id: 'rasterAngle',
    group: 'strategy',
    paramRef: 'rasterAngle',
    appliesTo: (operation) => takesPocketPattern(operation.kind)
      && operation.pocketPattern === 'parallel',
  },
  {
    id: 'cutDirection',
    group: 'strategy',
    paramRef: 'cutDirection',
    appliesTo: (operation) => operation.kind === 'pocket'
      || operation.kind === 'edge_route_inside'
      || operation.kind === 'edge_route_outside'
      || operation.kind === 'v_carve'
      || operation.kind === 'surface_clean'
      || operation.kind === 'rough_surface'
      || operation.kind === 'finish_surface'
      || operation.kind === 'finish_surface_cleanup'
      || isTrochoidalCarve(operation),
  },
  {
    id: 'machiningOrder',
    group: 'strategy',
    paramRef: 'machiningOrder',
    appliesTo: (operation) => clearingControlApplies(operation.kind, 'machiningOrder')
      || isEdgeRouteKind(operation.kind),
  },
  {
    id: 'movesBetweenCuts',
    group: 'strategy',
    paramRef: 'movesBetweenCuts',
    appliesTo: (operation, tool) => canStayDown(operation.kind, tool?.type),
  },
  { id: 'edgeStrategy', group: 'strategy', paramRef: 'edgeStrategy', appliesTo: isRoughEdgeRoute },
  {
    id: 'carveStrategy',
    group: 'strategy',
    paramRef: 'edgeStrategy',
    appliesTo: (operation) => operation.kind === 'follow_line',
  },
  {
    id: 'trochoidalCutWidth',
    group: 'strategy',
    paramRef: 'trochoidalCutWidth',
    appliesTo: isTrochoidalOperation,
  },
  {
    id: 'trochoidalAdvance',
    group: 'strategy',
    paramRef: 'trochoidalAdvance',
    appliesTo: isTrochoidalOperation,
  },
  { id: 'trochoidalCarveChannel', group: 'strategy', appliesTo: isTrochoidalCarve },
  {
    id: 'scallopHeight',
    group: 'strategy',
    paramRef: 'scallopHeight',
    appliesTo: (operation, tool) => operation.kind === 'finish_surface'
      && (tool?.type === 'ball_endmill' || tool?.type === 'tapered_ball_endmill'),
  },
  {
    id: 'stepover',
    group: (operation) => operation.kind === 'finish_surface' ? 'advanced' : 'strategy',
    paramRef: 'stepover',
    // Waterline finishing spaces its rings adaptively, so a ratio means nothing.
    appliesTo: (operation, tool) => operation.kind !== 'follow_line'
      && operation.kind !== 'drilling'
      && operation.kind !== 'v_carve_medial'
      && operation.kind !== 'edge_route_inside'
      && operation.kind !== 'edge_route_outside'
      && !isWaterlineFinish(operation)
      && !(operation.kind === 'finish_surface' && operation.pocketPattern === 'constant_scallop' && (tool?.type === 'ball_endmill' || tool?.type === 'tapered_ball_endmill'))
      && !scallopHeightReplacesSpacing(operation, tool),
  },
  {
    id: 'followModelSurface',
    group: 'strategy',
    appliesTo: supportsFollowSurfaceRough,
  },
  { id: 'slopeFilter', group: 'strategy', appliesTo: (operation) => operation.kind === 'finish_surface' },
  {
    id: 'adaptiveRefinement',
    group: 'strategy',
    paramRef: 'adaptiveRefinement',
    appliesTo: isWaterlineFinish,
  },
  {
    id: 'adaptiveSpacing',
    group: 'advanced',
    paramRef: 'adaptiveSpacing',
    appliesTo: (operation, tool) => isWaterlineFinish(operation)
      && (operation.waterlineAdaptiveRefinement ?? true)
      && !scallopHeightReplacesSpacing(operation, tool),
  },
  {
    id: 'maxRings',
    group: 'advanced',
    paramRef: 'maxRings',
    appliesTo: (operation) => isWaterlineFinish(operation) && (operation.waterlineAdaptiveRefinement ?? true),
  },
  // ── Entry & retract — how the cutter gets into and out of the cut.
  { id: 'entryStrategy', group: 'entry', paramRef: 'entryStrategy', appliesTo: supportsEntryStrategy },
  {
    id: 'entryRampAngle',
    group: 'entry',
    paramRef: 'entryRampAngle',
    // One row for both users of the angle: a ramping/helical entry, and helical
    // drilling. The two predicates are disjoint (drilling offers no entry
    // strategy), so the field still renders from exactly one place.
    appliesTo: (operation) => (supportsEntryStrategy(operation)
      && resolvedEntryStrategy(operation) !== 'plunge')
      || (operation.kind === 'drilling' && operation.drillType === 'helical'),
  },
  {
    id: 'entryHelixDiameter',
    group: 'entry',
    paramRef: 'entryHelixDiameter',
    // Deliberately not offered for helical drilling: there the selected circle
    // defines the bore diameter, not this shared setting (issue #412).
    appliesTo: (operation) => supportsEntryStrategy(operation) && resolvedEntryStrategy(operation) === 'helix',
  },
  {
    // XY approach & exit (issue #695). Shown in the same group as the Z entry
    // but gated independently of it: the two compose, and hiding this row
    // behind a particular Z strategy would imply a dependency that does not
    // exist.
    //
    // Offered wherever the operation could reach a surface that survives into
    // the part: a finish pass that cuts walls, or a roughing pass whose rings
    // ARE the finished wall.
    //
    // The roughing half asks the generator's own predicate rather than
    // restating half of it. It was previously the pattern term alone,
    // deliberately ungated on `stockToLeaveRadial` so that changing the stock
    // could not make the row vanish — but the result was a control the user
    // could pick while the generator quietly ignored it, because stock left
    // means a finish pass comes back and machines the mark away. Offering a
    // setting that cannot change the program is the worse of the two, and the
    // stored value survives the row disappearing, so a choice made at zero
    // stock is still there when the stock goes back to zero.
    //
    // An edge route cuts nothing but wall contours, so a finish one always
    // qualifies — except as trochoidal roughing, which enters through its own
    // helix away from the wall and reaches the wall by widening orbits. There
    // is no descent onto the wall there for a lead to move.
    id: 'xyLeadStrategy',
    group: 'entry',
    paramRef: 'xyLeadStrategy',
    appliesTo: (operation) => {
      if (isTrochoidalEdgeRoughing(operation) || isFollowSurfaceRough(operation)) return false
      const carries = isEdgeRouteKind(operation.kind)
        || operation.kind === 'pocket'
        || operation.kind === 'surface_clean'
        || operation.kind === 'rough_surface'
      if (!carries) return false
      if (operation.pass === 'finish') {
        return isEdgeRouteKind(operation.kind) || operation.finishWalls
      }
      return roughingRingIsTheFinishedWall(operation)
    },
  },
  {
    id: 'retractHeight',
    group: 'entry',
    paramRef: 'retractHeight',
    appliesTo: (operation) => operation.kind === 'drilling',
  },
  // ── Corners.
  {
    id: 'roundOutsideCorners',
    group: 'corners',
    appliesTo: (operation) => (clearingControlApplies(operation.kind, 'roundOutsideCorners')
      || operation.kind === 'edge_route_outside')
      && !(isFollowSurfaceRough(operation) && operation.pocketPattern === 'parallel'),
  },
  {
    id: 'roundLinkCorners',
    group: 'corners',
    appliesTo: (operation) => usesTangentLinks(operation.kind, operation.pocketPattern)
      && !isFollowSurfaceRough(operation),
  },
  {
    id: 'cleanWallCorners',
    group: 'corners',
    // Only meaningful once the interior rings are already rounded. Which kinds
    // participate at all is CLEARING_CONTROL_SUPPORT's call (#616); the pattern
    // and rounding conditions stay local, exactly as at the generators.
    //
    // Withheld from a trochoidal ROUGH pass: the orbit emitter takes the raw
    // ring centrelines and never receives the wall-cleanup context, so toggling
    // this changes nothing (measured; a contour pocket on the same fixture does
    // change).
    //
    // And withheld from any finish pass not cutting walls. Wall-corner cleanup
    // acts on the wall contour; a finish pass with `finishWalls` off emits no
    // wall at all, so there is nothing for it to clean — which a floor-only
    // trochoidal finish made visible, but is just as true of a contour one.
    appliesTo: (operation) => clearingControlApplies(operation.kind, 'cleanWallCorners')
      && !isFollowSurfaceRough(operation)
      && operation.pocketPattern !== 'parallel'
      && (operation.pass === 'finish' ? operation.finishWalls : operation.pocketPattern !== 'trochoidal')
      && (operation.roundOutsideCorners ?? false),
  },
  {
    id: 'cornerRelief',
    group: 'corners',
    paramRef: 'cornerRelief',
    // Not offered on a trochoidal pocket. The relief pass descends on the
    // pass's own tool-centre path where it turns the corner, and an orbit never
    // traces the ring corner a contour does — so the pass finds no corner cut,
    // emits one `cornerReliefCornerNotCut` per corner, and adds no relief. The
    // row would offer a setting that cannot change the program, the same reason
    // `xyLeadStrategy` above is withheld from trochoidal edge roughing.
    appliesTo: (operation) => (clearingControlApplies(operation.kind, 'cornerRelief')
      && !isTrochoidalPocket(operation))
      || isEdgeRouteKind(operation.kind),
  },
  // ── Drilling — applies to one kind, so the group is absent everywhere else.
  {
    id: 'drillType',
    group: 'drilling',
    paramRef: 'drillType',
    appliesTo: (operation) => operation.kind === 'drilling',
  },
  {
    id: 'peckDepth',
    group: 'drilling',
    paramRef: 'peckDepth',
    appliesTo: (operation) => operation.kind === 'drilling'
      && (operation.drillType === 'peck' || operation.drillType === 'chip_breaking'),
  },
  {
    id: 'dwellTime',
    group: 'drilling',
    paramRef: 'dwell',
    appliesTo: (operation) => operation.kind === 'drilling' && operation.drillType === 'dwell',
  },
  {
    id: 'countersinkDiameter',
    group: 'drilling',
    paramRef: 'countersinkDiameter',
    appliesTo: isCountersinkDrill,
  },
  { id: 'countersinkDepth', group: 'drilling', appliesTo: isCountersinkDrill },
  // ── Output — G-code detail, set once per machine.
  { id: 'arcFitting', group: 'output', appliesTo: always },
]

/**
 * Whether the operation description shows its textarea (issue #1102,
 * proposal 10). An empty note starts as a "+ Add note" link; revealing it or
 * having a stored note shows the textarea. `revealed` is the user's click —
 * kept here rather than in the component so the rule is testable on its own.
 */
export function operationNoteShowsTextarea(revealed: boolean, storedDescription: string): boolean {
  return revealed || storedDescription.trim().length > 0
}

/**
 * The fields of `group` that apply to `operation`, in render order. An empty
 * result means the group must not render at all.
 */
export function operationFieldsForGroup(
  group: OperationFieldGroupId,
  operation: Operation,
  tool?: Tool | null,
): OperationFieldSpec[] {
  return OPERATION_FIELDS.filter((field) => {
    const fieldGroup = typeof field.group === 'function' ? field.group(operation) : field.group
    if (isRotaryOperationKind(operation.kind) && !['name', 'description', 'kind', 'enabled', 'target', 'targetSource', 'tool', 'stepover', 'stepdown', 'stockToLeaveRadial', 'feed', 'plungeFeed', 'rpm', 'rotaryChuckSupport', 'rotaryTailSupport', 'rotaryPassDirection', 'rotaryContinuousHelix'].includes(field.id)) return false
    if (operation.kind === 'plasma_profile' && !['name', 'description', 'kind', 'enabled', 'target', 'targetSource', 'tool', 'feed', 'arcFitting'].includes(field.id)) return false
    return fieldGroup === group && field.appliesTo(operation, tool)
  })
}

/** The setting a collapsed group shows beside its title, in order of preference. */
const GROUP_SUMMARY_FIELDS: Partial<Record<OperationFieldGroupId, readonly OperationFieldId[]>> = {
  identity: ['name'],
  tool: ['tool'],
  depth: ['stepdown', 'carveDepth', 'maxCarveDepth'],
  feeds: ['rpm', 'feed'],
  strategy: ['pattern', 'edgeStrategy', 'carveStrategy', 'rotaryPassDirection'],
  entry: ['entryStrategy'],
  drilling: ['drillType'],
}

/**
 * Which of a group's visible fields sums it up while it is collapsed (#1455).
 * Only a field the group shows qualifies, so a summary never reports a stored
 * value the operation ignores, such as a V-carve's entry method.
 */
export function operationGroupSummaryField(
  group: OperationFieldGroupId,
  fields: readonly OperationFieldSpec[],
): OperationFieldId | undefined {
  return GROUP_SUMMARY_FIELDS[group]?.find((id) => fields.some((field) => field.id === id))
}

/** Copy only the settings the current operation exposes for its selected cutter. */
export function operationToolPresetPatch(
  operation: Operation,
  tool: Tool,
  preset: ToolCuttingSettings,
  units: Tool['units'],
): Partial<Pick<Operation, ToolPresetField>> {
  if (tool.type === 'plasma' || operation.kind === 'plasma_profile') return {}
  const fields = new Set(OPERATION_FIELD_GROUPS.flatMap(({ id }) =>
    operationFieldsForGroup(id, operation, tool).map((field) => field.id)))
  const settings = convertToolPresetUnits(preset, tool.units, units)
  const patch: Partial<Pick<Operation, ToolPresetField>> = {}
  for (const field of TOOL_PRESET_FIELDS) {
    if (fields.has(field)) patch[field] = settings[field]
  }
  return patch
}
