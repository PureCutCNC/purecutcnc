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
 * Pure change-detection for the per-operation toolpath cache (issue #518).
 *
 * Answers two questions with no geometry, no React, and no store state:
 *
 * - `featureInstanceComputationEquals` — did one feature row change in any way
 *   toolpath generation can see?
 * - `diffToolpathInputs` — across two project snapshots, which feature ids
 *   changed in a toolpath-relevant way, and is per-feature narrowing valid at
 *   all (or must every operation regenerate)?
 * - `operationFootprint` / `operationAffectedByChange` — the spatial model
 *   slice S3 narrows with: which world-XY region does one operation read, and
 *   can a change to a given set of feature ids reach it?
 *
 * Every comparison is identity-first: deep compares run only for values whose
 * identity already differs, so an unchanged project stays O(n) with no
 * serialization. Deep comparison reuses `projectsEqual`
 * (`src/store/helpers/normalize.ts`) rather than a second deep-equal — except
 * `modelAssets`, whose megabyte base64 payloads must never be serialized, so
 * it is compared by key set plus per-value reference identity instead
 * (`modelAssetsEquivalent` below).
 */

import { findMillingOperationTool } from '../../toolPolicy'
import type {
  Bounds2D,
  FeatureInstance,
  Operation,
  PersistedImportedMesh,
  Project,
  ProjectMeta,
  SketchProfile,
} from '../../types/project'
import { getProfileBounds, getStockBounds, isRotaryOperationKind } from '../../types/project'
import { isBarStock } from '../../types/barStock'
import { projectsEqual } from '../../store/helpers/normalize'
import { isConstruction, isRegion } from '../../store/helpers/featureRoles'
import { resolveFeatureInstances, resolveFeatureRow } from '../../store/helpers/resolveFeatures'
import { getFeatureGeometryProfiles } from '../../text'
import { projectRapidSpeeds } from '../gcode/rapidSpeed'
import { modelClearanceTopZ, normalizeToolForProject } from './geometry'
import { foldsNonTargetSubtracts } from './resolver'

/**
 * The `ProjectMeta` fields read during toolpath generation.
 *
 * `meta` is compared only through this list — never wholesale. `meta.modified`
 * is rewritten by essentially every store action (~100 sites across every
 * slice), so comparing `meta` by identity or deep equality would invalidate on
 * every mutation and silently undo this entire issue. It must be a field list.
 *
 * Any new `meta` field read by toolpath generation must be listed here.
 *
 * Deliberately excluded, verified: `machineDefinitions` and `selectedMachineId`
 * are post-processor/export inputs. Generation reads only the selected machine's
 * rapid speeds, which `machiningMetaEquivalent` compares by value; `name`, `created`, `modified`, `showFeatureInfo`,
 * `showDimensions`, and `copyMode` are metadata or display state.
 */
export const MACHINING_META_FIELDS = [
  'units', 'maxTravelZ', 'operationClearanceZ', 'modelAboveStock', 'clampClearanceXY', 'clampClearanceZ',
  // Bounds an Edge Route's vertical overcut (issue #834).
  'maxSpoilboardCutDepth',
  // Whether pockets, edge routes, 3D roughs and 3D finishes stay down between cuts (#1495, #1519, #1528, #1543).
  'movesBetweenCuts',
] as const

// Compare only the fields toolpath generation reads through the resolver
// (`resolveFeatureRow`, src/store/helpers/resolveFeatures.ts): definitionId,
// name, transform, constraints, z_top, z_bottom. Excluded (display-only):
//   visible, locked, folderId
// `name` is computation-relevant because it is embedded in user-visible
// toolpath warnings (`warnings[].params.name` — drilling.ts, carving.ts), so a
// cached result would otherwise keep the old name in the CAM panel after a
// rename. The alternative not taken: warnings could carry feature ids resolved
// to names at display time, which would let renames stop invalidating, but
// that touches every warning site and its i18n params and is out of scope.
// `folderId` is excluded deliberately: a feature's machining role lives on its
// definition (`FeatureDefinition.operation`), and `sectionForOperation`
// (`src/store/helpers/featureRoles.ts`) derives the tree section from that
// role rather than from the folder, so folder membership cannot change
// generated geometry. Folder-group transforms are baked into instance
// `transform` values, which are compared.
// Any new computation-relevant field added to FeatureInstance must be listed here.
export function featureInstanceComputationEquals(a: FeatureInstance, b: FeatureInstance): boolean {
  if (a === b) return true
  const aTransform = a.transform
  const bTransform = b.transform
  const transformEqual = aTransform === bTransform || (
    aTransform.a === bTransform.a
    && aTransform.b === bTransform.b
    && aTransform.c === bTransform.c
    && aTransform.d === bTransform.d
    && aTransform.e === bTransform.e
    && aTransform.f === bTransform.f
  )
  return (
    a.definitionId === b.definitionId
    && a.name === b.name
    // Which face a feature is authored on decides which setups may target it
    // (issue #944), so it invalidates like any other targeting input.
    && a.authoringFace === b.authoringFace
    && transformEqual
    && (a.constraints === b.constraints || projectsEqual(a.constraints, b.constraints))
    // The baseline bends the run's geometry, so a changed layout has to
    // regenerate its toolpaths — otherwise curving text leaves the straight
    // run's cut behind.
    && (a.textLayout === b.textLayout || projectsEqual(a.textLayout ?? null, b.textLayout ?? null))
    && a.z_top === b.z_top
    && a.z_bottom === b.z_bottom
  )
}

export interface ToolpathInputDiff {
  /** Ids whose toolpath-relevant input changed, plus every added and every removed id. */
  changedFeatureIds: Set<string>
  /** When true no per-feature narrowing is valid and every operation must regenerate. */
  invalidatesEveryOperation: boolean
}

/**
 * Whether two `meta` records agree on every machining-relevant field.
 *
 * Compares `MACHINING_META_FIELDS` only, never the record as a whole: the
 * other fields (`modified`, `name`, display state, machine selection, …)
 * cannot change generated geometry, and `modified` churns on nearly every
 * store action. Identity-first: a shared `meta` record compares equal in O(1).
 */
function machiningMetaEquivalent(a: ProjectMeta, b: ProjectMeta): boolean {
  if (a === b) return true
  for (const field of MACHINING_META_FIELDS) {
    if (a[field] !== b[field]) return false
  }
  // They decide when a lift is clearly faster than staying down (#1495).
  const before = projectRapidSpeeds(a)
  const after = projectRapidSpeeds(b)
  return before.xy === after.xy && before.z === after.z
}

/**
 * Whether two model-asset records are equivalent for toolpath purposes.
 *
 * Compares the **key set**, then each value by **reference identity** — never
 * the payload. `PersistedImportedMesh.positions`/`indices` are base64 strings,
 * megabytes for a real import, and the `projectsEqual` deep compare would
 * serialize them on every diff (identity churns here even without a mesh
 * change: `addFeature` spreads `modelAssets` unconditionally).
 *
 * Identity is sufficient and conservative: persisted mesh payloads are
 * immutable blobs, so a genuinely changed asset gets a new reference, and
 * identity-differs → invalidate is the safe direction. An in-place mutation
 * of a shared asset would defeat it, which the store's immutability
 * convention forbids.
 */
function modelAssetsEquivalent(
  a: Record<string, PersistedImportedMesh>,
  b: Record<string, PersistedImportedMesh>,
): boolean {
  if (a === b) return true
  const aKeys = Object.keys(a)
  if (aKeys.length !== Object.keys(b).length) return false
  for (const key of aKeys) {
    if (!(key in b) || a[key] !== b[key]) return false
  }
  return true
}

/**
 * Diff two project snapshots for toolpath-relevant input changes.
 *
 * Pure: never mutates either argument, and identical snapshots
 * (`previous === next`) return an empty set with `invalidatesEveryOperation`
 * false in O(1).
 *
 * `invalidatesEveryOperation` covers inputs that every operation can read,
 * regardless of its feature targets:
 *
 * - `project.dimensions` — named dimensions feed `resolveDimensionRef`, which
 *   resolves every feature's `z_top`/`z_bottom` in `resolveFeatureZSpan`
 *   (`src/engine/toolpaths/geometry.ts`). Small record whose identity does
 *   not churn on ordinary mutations, so it stays on `projectsEqual`'s deep
 *   compare.
 * - `project.meta` machining fields — `units` feeds `normalizeToolForProject`
 *   (`src/engine/toolpaths/geometry.ts`), `maxTravelZ` / `clampClearanceXY` /
 *   `clampClearanceZ` feed clamp clearance and travel-limit checks
 *   (`src/engine/toolpaths/clamps.ts`, `modelProtection.ts`), and
 *   `operationClearanceZ` feeds retract heights (`geometry.ts`). Compared only
 *   through the exported `MACHINING_META_FIELDS` list — never wholesale, since
 *   `meta.modified` churns on nearly every store action.
 * - `project.modelAssets` — STL payloads behind imported-model features,
 *   compared by key set plus per-value reference identity, never by content
 *   (see `modelAssetsEquivalent`).
 * - feature **order** — per-band topology is order-dependent
 *   (`resolver.ts`, `regions.ts`), so a pure reorder is a real change.
 *
 * `changedFeatureIds` covers per-feature input: added/removed rows, rows whose
 * computation-relevant fields changed, and rows whose referenced
 * `FeatureDefinition` changed (geometry lives on the definition, so an
 * instance row can be byte-identical while its profile changed). A definition
 * missing on either side counts as changed — unknown means invalidate.
 */
export function diffToolpathInputs(previous: Project, next: Project): ToolpathInputDiff {
  if (previous === next) {
    return { changedFeatureIds: new Set<string>(), invalidatesEveryOperation: false }
  }

  const changedFeatureIds = new Set<string>()
  const previousById = new Map(previous.features.map((feature) => [feature.id, feature]))
  const nextById = new Map(next.features.map((feature) => [feature.id, feature]))

  // Every added and every removed id.
  for (const feature of next.features) {
    if (!previousById.has(feature.id)) changedFeatureIds.add(feature.id)
  }
  for (const feature of previous.features) {
    if (!nextById.has(feature.id)) changedFeatureIds.add(feature.id)
  }

  // Ids present in both arrays: row-level diff, then definition-level diff.
  for (const id of previousById.keys()) {
    const previousRow = previousById.get(id)
    const nextRow = nextById.get(id)
    if (!previousRow || !nextRow) continue
    if (!featureInstanceComputationEquals(previousRow, nextRow)) {
      changedFeatureIds.add(id)
      continue
    }
    const previousDefinition = previous.featureDefinitions[previousRow.definitionId]
    const nextDefinition = next.featureDefinitions[nextRow.definitionId]
    if (previousDefinition === undefined || nextDefinition === undefined) {
      changedFeatureIds.add(id)
      continue
    }
    if (previousDefinition !== nextDefinition && !projectsEqual(previousDefinition, nextDefinition)) {
      changedFeatureIds.add(id)
    }
  }

  // The order of the ids present in both feature arrays is load-bearing:
  // per-band topology depends on feature order, so a pure reorder
  // invalidates every operation.
  const previousOrder = previous.features
    .filter((feature) => nextById.has(feature.id))
    .map((feature) => feature.id)
  const nextOrder = next.features
    .filter((feature) => previousById.has(feature.id))
    .map((feature) => feature.id)
  const orderChanged = previousOrder.length !== nextOrder.length
    || previousOrder.some((id, index) => id !== nextOrder[index])

  const invalidatesEveryOperation =
    orderChanged
    || !machiningMetaEquivalent(previous.meta, next.meta)
    || (previous.dimensions !== next.dimensions && !projectsEqual(previous.dimensions, next.dimensions))
    || !modelAssetsEquivalent(previous.modelAssets, next.modelAssets)
    // A distant model can change the safe plane on either face (#1402).
    || (changedFeatureIds.size > 0 && (
      modelClearanceTopZ(previous) !== modelClearanceTopZ(next)
      || modelClearanceTopZ(previous, true) !== modelClearanceTopZ(next, true)
    ))

  return { changedFeatureIds, invalidatesEveryOperation }
}

// ============================================================================
// Per-operation read footprints (issue #518, slice S3a)
// ============================================================================

/**
 * The world-XY region in which a feature change can affect one operation,
 * plus the operation's direct targets. Pure: computed from the project and
 * operation alone, mutates neither.
 *
 * The target-bbox model is sound because (verified against the generators,
 * see the S3a slice instructions):
 *
 * - an island or obstacle only counts if it intersects the target union
 *   (`resolver.ts`), so it lies inside the target bbox;
 * - remote changes to the model clearance plane on either face already
 *   invalidate all operations in `diffToolpathInputs`;
 * - protected-footprint paths only subtract where they intersect the
 *   operation's own coverage;
 * - rest machining is materialized as region features at creation time, so it
 *   adds no live operation-to-operation dependency.
 *
 * There *is* one such dependency, and this footprint does not carry it: #739
 * made `discoverNonTargetSubtracts` (`resolver.ts`) read every other
 * operation's target list and enabled flag, so which subtracts fold into a
 * region depends on what else the project machines. That is captured outside
 * this model, by the `machinedElsewhere` stamp on `ToolpathCacheInputs`
 * (issue #749), which feeds the changed ids back through
 * `operationAffectedByChange` below — the footprint answers "does this feature
 * reach me", which is the right question for an ownership change too. Stated
 * here because this comment previously claimed no such dependency existed, and
 * that claim is what let the fold ship with a cache that ignored it.
 *
 * A plasma operation has a second: its outline-before-hole warning reads the
 * plasma operations that run after it, and its cut order starts from the
 * machine origin (issue #958). Both are captured the same way, outside this
 * model, by `plasmaCutOrderInputs` in `cacheInputsValid`.
 *
 * Around-the-bar rotary rough/finish are the one place the region is not the
 * target's box grown by the tool: since rn-a they read every model that
 * overlaps their along span, wherever it stands across the bar, so their
 * region is that along span with no across limit (`rotaryReadBounds`).
 */
export interface OperationFootprint {
  /** World XY region in which a feature change can affect this operation. `null` = unknown. */
  bounds: Bounds2D | null
  /** Ids the operation targets directly. */
  targetFeatureIds: Set<string>
  /** True when the operation reads the whole model (stock-targeted surfacing). */
  readsWholeModel: boolean
}

/**
 * Compute the footprint of one operation.
 *
 * Unknown means invalidate — this function never guesses:
 *
 * - an empty target list has no spatial anchor;
 * - a target id whose row or definition fails to resolve;
 * - a target whose geometry yields no profiles;
 * - a missing tool, or one without a usable diameter (the footprint growth
 *   is expressed in tool diameters, so a diameter-less tool has no measure).
 */
export function operationFootprint(project: Project, operation: Operation): OperationFootprint {
  // Plasma reads all neighbouring outlines and holes; editable leads/start XY
  // have no milling-sized spatial bound. Keep every feature edit invalidating.
  if (operation.kind === 'plasma_profile') {
    return { bounds: null, targetFeatureIds: new Set(operation.target.source === 'features' ? operation.target.featureIds : []), readsWholeModel: false }
  }

  // Stock-targeted surface operations cut the whole model: no per-feature
  // narrowing applies. `bounds` carries the stock's world rectangle so the
  // `bounds === null` rule in `operationAffectedByChange` never fires for
  // them and their construction-only exemption still works.
  if (operation.target.source === 'stock') {
    return {
      bounds: getStockBounds(project.stock),
      targetFeatureIds: new Set<string>(),
      readsWholeModel: true,
    }
  }

  const targetFeatureIds = new Set(operation.target.featureIds)
  if (operation.target.featureIds.length === 0) {
    return { bounds: null, targetFeatureIds, readsWholeModel: false }
  }
  const rowById = new Map(project.features.map((feature) => [feature.id, feature]))
  for (const id of operation.target.featureIds) {
    if (!rowById.has(id)) {
      return { bounds: null, targetFeatureIds, readsWholeModel: false }
    }
  }
  const resolvedTargets = resolveFeatureInstances(project, operation.target.featureIds)
  if (resolvedTargets.length !== operation.target.featureIds.length) {
    // Every id has a row (checked above), so a shortfall means a definition
    // failed to resolve.
    return { bounds: null, targetFeatureIds, readsWholeModel: false }
  }

  // Union the profile bounds of every resolved target. Text features resolve
  // to one profile per glyph, so `getFeatureGeometryProfiles` must be used
  // rather than reading `sketch.profile` directly — a single-profile read
  // would under-measure multi-glyph text.
  const targetUnion = unionProfileBounds(
    resolvedTargets.flatMap((target) => getFeatureGeometryProfiles(target)),
  )
  if (targetUnion === null) {
    return { bounds: null, targetFeatureIds, readsWholeModel: false }
  }

  // An around-the-bar rotary rough or finish also reads every neighbour model
  // on the bar (#1155 rn-b), which the target's own box does not cover. Its
  // footprint is a different shape, with its own reasoning — see
  // `rotaryReadBounds`.
  if (isRotaryOperationKind(operation.kind)) {
    return {
      bounds: rotaryReadBounds(project, targetUnion),
      targetFeatureIds,
      readsWholeModel: false,
    }
  }

  // Reach through chained non-target subtracts (#751 §3).
  //
  // Discovery is transitive: a subtract touching a subtract touching the target
  // joins the region. So the operation reads geometry the target's own bbox does
  // not cover, and this narrowing would dismiss a change to it — measured, moving
  // a subtract four hops out changed the resolved region from 1800 to 1600 while
  // the cache still reported valid, serving a stale path. That is the same class
  // of drift as #749: what the resolver reads, and what this claims it reads,
  // going out of step.
  //
  // Grown by *bounding box* rather than by running discovery. Cheap — no Clipper,
  // no resolver setup to duplicate and let rot — and sound in the direction that
  // matters: real contact implies bbox contact, so this is a superset of the true
  // reach. It over-includes subtracts that are merely bbox-near, which costs a
  // little extra invalidation and never a stale path.
  //
  // It also covers the harder half, a *new* subtract joining the chain: to join,
  // it must touch the reach, so its bbox must contact this one, so it lands
  // inside these bounds and invalidates.
  //
  // 2026-08-25 maintainer decision: this static conservative footprint is the
  // permanent cache contract, not a placeholder for a future resolver read-set.
  // If its inputs cannot be resolved or bounded, return `bounds: null` so the
  // cache remains fail-closed rather than risking a stale toolpath.
  const reach = foldsNonTargetSubtracts(operation)
    ? growBoundsThroughTouchingSubtracts(project, targetUnion, targetFeatureIds)
    : targetUnion

  const tool = findMillingOperationTool(project, operation)
  if (!tool) {
    return { bounds: null, targetFeatureIds, readsWholeModel: false }
  }
  const toolDiameter = normalizeToolForProject(tool, project).diameter
  if (!Number.isFinite(toolDiameter) || toolDiameter <= 0) {
    return { bounds: null, targetFeatureIds, readsWholeModel: false }
  }

  // Grow the target union into the region this operation's cutter can reach.
  // The multiplier is relative to the tool diameter, so it is unit-free.
  //
  // Derived (issue #518, S5), not picked. What actually reaches past the
  // target bbox:
  //
  // - an outside edge route offsets the path by one radius and the cutter
  //   body extends another → 1 diameter;
  // - `buildProtectedFootprintPaths` expands features by about a tool radius
  //   when clipping coverage → half a diameter more;
  // - `trochoidalCutWidth` and `stockToLeaveRadial` genuinely extend the
  //   swept region → additive.
  //
  // So the margin is 2·toolDiameter + trochoidalCutWidth + stockToLeaveRadial,
  // ~1.33x the real geometric reach. `stepover` is deliberately **not** in the
  // sum: it is the spacing between passes *inside* the region, not an
  // extension past it. Do not "restore" it: the earlier 4·toolDiameter +
  // stepover margin was picked, not derived, and its generosity cost exactly
  // the benefit this issue exists to deliver — on the user's fixture it
  // reached 0.82" beyond the stock edge, so any nearby feature regenerated
  // the pocket. Being short would ship a stale toolpath; being generous
  // costs the invalidation win the user is measuring.
  const grow =
    2 * toolDiameter
    + (operation.trochoidalCutWidth ?? 0)
    + (operation.stockToLeaveRadial ?? 0)

  return {
    bounds: {
      minX: reach.minX - grow,
      maxX: reach.maxX + grow,
      minY: reach.minY - grow,
      maxY: reach.maxY + grow,
    },
    targetFeatureIds,
    readsWholeModel: false,
  }
}

/**
 * Whether a change to `changedFeatureIds` can affect the operation the
 * footprint was recorded for. Pure: mutates neither project snapshot.
 *
 * Returns true (regenerate) when:
 *
 * - `bounds === null` — the footprint is unknown, so relevance cannot be
 *   determined. Unknown means invalidate.
 * - `readsWholeModel` — the operation cuts the whole model, so every changed
 *   feature invalidates it, except one whose construction, region, or line
 *   role holds on every side where the feature exists
 *   (`roleExemptEverywhere`). Issue #199 guarantees construction geometry
 *   can never be a machining target, region mask, or CSG input — the
 *   `constructionExclusion` guard test fails the build if that regresses —
 *   and a region or line can only reach an operation whose target list
 *   contains it, which a stock-targeted operation has none of.
 * - otherwise, for each changed id: a direct target always invalidates
 *   (including a region or line — a targeted one IS the operation's input);
 *   a feature whose construction role holds on every side where it exists
 *   is skipped; a feature whose region or line role holds on every side
 *   where it exists and that is not a direct target is skipped — the
 *   generators split exactly `operation.target.featureIds` and never scan
 *   `project.features` for regions or lines, so a non-target one cannot
 *   reach this operation.
 *   Requiring the role on every side where the feature exists, with absence
 *   raising no objection, is what lets a newly added or removed
 *   region/line/construction feature stay exempt while a to/from-role
 *   conversion still invalidates; any other changed feature invalidates when
 *   its world
 *   bbox in `previous` **or** in `next` intersects the footprint — checking
 *   both sides is what catches a feature that moved into or out of the
 *   footprint. A side where the feature does not exist contributes nothing;
 *   a side where it exists but its bbox cannot be computed invalidates.
 *
 * Bbox intersection is inclusive: touching bounds count as intersecting.
 */
export function operationAffectedByChange(
  footprint: OperationFootprint,
  previous: Project,
  next: Project,
  changedFeatureIds: ReadonlySet<string>,
): boolean {
  if (footprint.bounds === null) return true
  const bounds = footprint.bounds

  if (footprint.readsWholeModel) {
    for (const id of changedFeatureIds) {
      // A stock-targeted operation has no target list, so no region or line
      // can be an input for it: both are as irrelevant as construction
      // geometry, while a to/from-role conversion still invalidates.
      const constructionExempt = roleExemptEverywhere(
        featureConstructionStatus(previous, id),
        featureConstructionStatus(next, id),
      )
      const targetGatedExempt = TARGET_GATED_EXEMPT_ROLES.some((status) =>
        roleExemptEverywhere(status(previous, id), status(next, id)),
      )
      if (!constructionExempt && !targetGatedExempt) return true
    }
    return false
  }

  for (const id of changedFeatureIds) {
    if (footprint.targetFeatureIds.has(id)) return true
    if (roleExemptEverywhere(
      featureConstructionStatus(previous, id),
      featureConstructionStatus(next, id),
    )) {
      continue
    }
    // A region or line that is not a direct target cannot reach this
    // operation: every generator splits exactly `operation.target.featureIds`
    // (`splitFeatureTargets`) and never scans `project.features` for regions
    // or lines — a region can only filter an operation that targets it, and
    // line features are machinable path geometry consumed only through the
    // target list (verified in the S6/S7 slice instructions). Unlike the
    // construction skip above, this exemption is target-gated: a targeted
    // region or line IS the operation's input, so the target check above
    // returns before it is consulted. Requiring the role on every side where
    // the feature exists, with absence raising no objection, mirrors the
    // construction rule: converting a feature to or from one of these roles
    // changes what the operation sees and must still invalidate, while an
    // added or removed region/line stays exempt. `.some` keeps the role
    // reads lazy: they run only for the changed id at hand and stop at the
    // first exempt role.
    if (
      !footprint.targetFeatureIds.has(id)
      && TARGET_GATED_EXEMPT_ROLES.some((status) =>
        roleExemptEverywhere(status(previous, id), status(next, id)),
      )
    ) {
      continue
    }
    const previousBounds = featureWorldBounds(previous, id)
    if (previousBounds === undefined) return true
    const nextBounds = featureWorldBounds(next, id)
    if (nextBounds === undefined) return true
    if (previousBounds !== null && boundsIntersect(previousBounds, bounds)) return true
    if (nextBounds !== null && boundsIntersect(nextBounds, bounds)) return true
  }
  return false
}

/** Do two boxes overlap or touch? Touching counts: contact is what chains a subtract on. */
function boundsTouch(left: Bounds2D, right: Bounds2D): boolean {
  return left.minX <= right.maxX && right.minX <= left.maxX
    && left.minY <= right.maxY && right.minY <= left.maxY
}

/**
 * Grow `seed` to cover every non-target subtract reachable through a chain of
 * touching subtracts (#751 §3).
 *
 * Bounding boxes only, deliberately. The resolver decides contact exactly, with
 * Clipper, against resolved geometry; repeating that here would mean duplicating
 * its setup and letting the copy drift — the #749 failure. A bbox test is a
 * superset of real contact (two shapes cannot touch unless their boxes do), so
 * this can over-reach but never under-reach, and over-reaching only costs an
 * extra regeneration.
 *
 * Terminates for the same reason the resolver's own loop does: `remaining` only
 * shrinks and a pass that adds nothing ends it.
 */
function growBoundsThroughTouchingSubtracts(
  project: Project,
  seed: Bounds2D,
  targetFeatureIds: Set<string>,
): Bounds2D {
  let remaining = project.features
    .filter((feature) => !targetFeatureIds.has(feature.id))
    .filter((feature) => {
      const definition = project.featureDefinitions[feature.definitionId]
      return definition !== undefined && definition.operation === 'subtract'
    })
    .map((feature) => ({ id: feature.id, bounds: featureWorldBounds(project, feature.id) }))
    .filter((entry): entry is { id: string, bounds: Bounds2D } => entry.bounds !== null && entry.bounds !== undefined)

  const grown = { ...seed }
  for (;;) {
    const joined = remaining.filter((entry) => boundsTouch(grown, entry.bounds))
    if (joined.length === 0) {
      return grown
    }
    for (const entry of joined) {
      grown.minX = Math.min(grown.minX, entry.bounds.minX)
      grown.maxX = Math.max(grown.maxX, entry.bounds.maxX)
      grown.minY = Math.min(grown.minY, entry.bounds.minY)
      grown.maxY = Math.max(grown.maxY, entry.bounds.maxY)
    }
    const joinedIds = new Set(joined.map((entry) => entry.id))
    remaining = remaining.filter((entry) => !joinedIds.has(entry.id))
  }
}

/**
 * The world region an around-the-bar rotary rough or finish reads (#1155 rn-b,
 * corrected in fix 1).
 *
 * Since rn-a these kinds sample every STL model whose along extent overlaps
 * their cut range, not only the models they target, and the cut range is
 * clamped to the target's own along extent. The generator's neighbour cull
 * (`rotaryNeighbourModels` in `rotaryOperation.ts`) tests **only** that along
 * overlap: a model's across position never excludes it. So the read set is the
 * along span with **no across restriction at all**.
 *
 * The along figure is the resolved targets' own profile-bounds extent, the same
 * source `featureWorldBounds` measures a changed feature with, so both sides of
 * the test live in one frame, and the generator's cut range lies inside it
 * (`rotaryAlongRange` clamps to the target extent). It is deliberately *not*
 * widened: the generator's overlap cull is exact, so a model wholly outside the
 * span is not read, and a change to it must stay free.
 *
 * The across direction must not be bounded by the stock's rectangle, and that
 * was fix 1's defect: Y on the Around face is the unrolled sheet's across
 * coordinate, one circumference wide (`π·diameter`, centred on the bar's
 * centreline — `aroundFrame`), not the stock's own across extent. A neighbour
 * moved to across 15 on a Ø20 bar sits outside the stock rectangle yet squarely
 * on the sheet, still overlaps the along span, and still changes the regenerated
 * path; the stock-clipped bound reported both cache checks valid. Leaving the
 * across direction open is the exact inverse of the generator's cull — it can
 * over-invalidate only for a model the generator would still join, which is the
 * conservative direction.
 *
 * A non-bar stock names no cross-section, and the rotary generator refuses such
 * an operation anyway, so the footprint is unknown and the change invalidates.
 */
function rotaryReadBounds(project: Project, targetUnion: Bounds2D): Bounds2D | null {
  if (!isBarStock(project.stock)) return null
  return project.stock.axis === 'x'
    ? {
        minX: targetUnion.minX,
        maxX: targetUnion.maxX,
        minY: Number.NEGATIVE_INFINITY,
        maxY: Number.POSITIVE_INFINITY,
      }
    : {
        minX: Number.NEGATIVE_INFINITY,
        maxX: Number.POSITIVE_INFINITY,
        minY: targetUnion.minY,
        maxY: targetUnion.maxY,
      }
}

/** Union of profile bounds; `null` when `profiles` is empty. */
function unionProfileBounds(profiles: SketchProfile[]): Bounds2D | null {
  let union: Bounds2D | null = null
  for (const profile of profiles) {
    const profileBounds = getProfileBounds(profile)
    if (union === null) {
      union = {
        minX: profileBounds.minX,
        maxX: profileBounds.maxX,
        minY: profileBounds.minY,
        maxY: profileBounds.maxY,
      }
    } else {
      union.minX = Math.min(union.minX, profileBounds.minX)
      union.maxX = Math.max(union.maxX, profileBounds.maxX)
      union.minY = Math.min(union.minY, profileBounds.minY)
      union.maxY = Math.max(union.maxY, profileBounds.maxY)
    }
  }
  return union
}

/**
 * Whether `id` is construction geometry in `project`: `true`/`false` when the
 * row and its definition resolve, `null` when they do not (unknown). The
 * operation role lives on the definition, never on the instance row.
 */
function featureConstructionStatus(project: Project, id: string): boolean | null {
  const row = project.features.find((feature) => feature.id === id)
  if (!row) return null
  const definition = project.featureDefinitions[row.definitionId]
  if (!definition) return null
  return isConstruction(definition)
}

/**
 * Whether `id` is a region (machining mask) in `project`: `true`/`false` when
 * the row and its definition resolve, `null` when they do not (unknown). The
 * operation role lives on the definition, never on the instance row.
 */
function featureRegionStatus(project: Project, id: string): boolean | null {
  const row = project.features.find((feature) => feature.id === id)
  if (!row) return null
  const definition = project.featureDefinitions[row.definitionId]
  if (!definition) return null
  return isRegion(definition)
}

/**
 * Whether `id` is a line feature (machinable path geometry) in `project`:
 * `true`/`false` when the row and its definition resolve, `null` when they
 * do not (unknown). The operation role lives on the definition, never on
 * the instance row.
 *
 * Unlike `featureRegionStatus` there is no `isLine` predicate in
 * `featureRoles.ts` to reuse, and that file is outside this slice's allowed
 * set, so the role check is spelled inline: `definition.operation === 'line'`.
 */
function featureLineStatus(project: Project, id: string): boolean | null {
  const row = project.features.find((feature) => feature.id === id)
  if (!row) return null
  const definition = project.featureDefinitions[row.definitionId]
  if (!definition) return null
  return definition.operation === 'line'
}

/**
 * Machining roles that can reach an operation only as an explicit target: a
 * region is a machining-area *filter* and a line is machinable path
 * geometry; both are consumed through the operation's own target list and
 * never by scanning `project.features` (S6/S7 verifications). A feature
 * holding one of these roles on every side where it exists, and absent from
 * `targetFeatureIds`, cannot affect the operation, so it is exempt.
 *
 * Construction geometry is deliberately not in this list: its exemption is
 * unconditional (issue #199) and is checked separately, without the target
 * gate. The target gate is the point — a targeted region or line IS the
 * operation's input and must invalidate on any change.
 */
const TARGET_GATED_EXEMPT_ROLES: ReadonlyArray<(project: Project, id: string) => boolean | null> = [
  featureRegionStatus,
  featureLineStatus,
]

/**
 * Whether a machining-role exemption (construction, region, or line) holds
 * for one feature across two snapshots, given its three-state role status on
 * each side: `true` = the feature holds the role, `false` = it does not,
 * `null` = it is absent on that side.
 *
 * The role must hold on every side where the feature exists, and absence
 * raises no objection:
 *
 * - present on both sides and holding the role on both → exempt;
 * - **added** or **removed** while holding the role → exempt — the S6b fix:
 *   the earlier "role on both sides" test never fired for an added feature
 *   (its `previous` status is `null`), so drawing a region or construction
 *   feature still regenerated everything;
 * - converted to or from the role → not exempt, in both directions;
 * - holding the role on neither side (both `false`, or absent on both) →
 *   not exempt — the caller falls through to the bbox check, which is safe.
 */
function roleExemptEverywhere(previousStatus: boolean | null, nextStatus: boolean | null): boolean {
  return previousStatus !== false
    && nextStatus !== false
    && (previousStatus === true || nextStatus === true)
}

/**
 * The world bbox of one feature in one snapshot: `null` when the feature does
 * not exist on that side (contributes nothing), `undefined` when it exists
 * but its bbox cannot be computed (missing definition, or a geometry kind
 * with no profiles) — the caller must invalidate, never guess.
 */
function featureWorldBounds(project: Project, id: string): Bounds2D | null | undefined {
  const row = project.features.find((feature) => feature.id === id)
  if (!row) return null
  const resolved = resolveFeatureRow(project, row)
  if (!resolved) return undefined
  const union = unionProfileBounds(getFeatureGeometryProfiles(resolved))
  // `null` means "no profiles" — the row exists but has no measurable
  // geometry, which is uncomputable, not absent.
  return union === null ? undefined : union
}

/** Inclusive: touching bounds count as intersecting. */
function boundsIntersect(a: Bounds2D, b: Bounds2D): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY
}
