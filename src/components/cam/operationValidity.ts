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
 * Operation validity helpers shared between the CAM panel's "Add operation"
 * buttons and the feature-local "Quick Operation" context-menu actions.
 *
 * `getOperationAddHint` is the single source of truth for "can this operation
 * kind be created from the current selection?": it returns `null` when the
 * operation is valid, or a human-readable reason string when it is not. It was
 * extracted verbatim from `CAMPanel.tsx` so the panel's hints are unchanged.
 */

import { isRotaryOperationKind } from '../../types/project'
import { isBarStock } from '../../types/barStock'
import { operationFace, targetAllowedInSetup } from '../../engine/setupTargets'
import { activeFace } from '../../store/helpers/activeFace'
import type { SelectionState } from '../../store/types'
import type { Operation, OperationKind, OperationPass, OperationTarget, Project, SetupFace } from '../../types/project'
import { isConstruction, isMachinable, isRegion } from '../../store/helpers/featureRoles'
import { isVCarveCompatibleFeature } from '../../store/helpers/vcarveTargets'
import { featureHasClosedGeometry, featureHasShapeWithOperation } from '../../text'
import { resolvedFeatureMap, resolveFeatureInstances, type ResolvedSketchFeature } from '../../store/helpers/resolveFeatures'
import { featureReachableFromFace, judgeTargetsFromFace } from '../../engine/setupTargets'
import { aroundFeaturesActive } from '../../store/helpers/projectType'
import { camT } from './camI18n'
import { isFlatBottomVCarveTarget } from '../../engine/operations/operationChains'
import { machineMode, operationOffer, showsMillingAuthoring, type MachineMode } from './machineMode'

/** Every resolved feature of one project, keyed by id — what the hint reads. */
export type ResolvedFeatureMap = ReadonlyMap<string, ResolvedSketchFeature>

export function operationKindLabel(kind: OperationKind): string {
  switch (kind) {
    case 'plasma_profile':
      return camT('cam.plasma.title')
    case 'pocket':
      return camT('cam.opLabel.pocket')
    case 'v_carve':
      return camT('cam.opLabel.vCarve')
    case 'v_carve_medial':
      return camT('cam.opLabel.vCarveMedial')
    case 'edge_route_inside':
      return camT('cam.opLabel.edgeRouteInside')
    case 'edge_route_outside':
      return camT('cam.opLabel.edgeRouteOutside')
    case 'surface_clean':
      return camT('cam.opLabel.surfaceClean')
    case 'rotary_rough':
      return camT('cam.opLabel.rotaryRough')
    case 'rotary_finish':
      return camT('cam.opLabel.rotaryFinish')
    case 'rough_surface':
      return camT('cam.opLabel.roughSurface')
    case 'finish_surface':
      return camT('cam.opLabel.finishSurface')
    case 'finish_surface_cleanup':
      return camT('cam.opLabel.finishSurfaceCleanup')
    case 'follow_line':
      return camT('cam.opLabel.followLine')
    case 'drilling':
      return camT('cam.opLabel.drilling')
    default:
      return 'Unknown'
  }
}

export function operationRequiresClosedProfiles(kind: OperationKind): boolean {
  return kind === 'pocket' || kind === 'v_carve' || kind === 'v_carve_medial' || kind === 'edge_route_inside' || kind === 'edge_route_outside' || kind === 'surface_clean'
}

function emptySelectionHint(kind: OperationKind): string {
  switch (kind) {
    case 'drilling':
      return camT('cam.hint.empty.drilling')
    case 'follow_line':
      return camT('cam.hint.empty.followLine')
    case 'surface_clean':
      return camT('cam.hint.empty.surfaceClean')
    case 'v_carve':
    case 'v_carve_medial':
      return camT('cam.hint.empty.vCarve')
    case 'rough_surface':
    case 'finish_surface':
    case 'finish_surface_cleanup':
      return camT('cam.hint.empty.roughSurface')
    default:
      return camT('cam.hint.empty.default')
  }
}

/** The face the active setup turns up. A project without setups has only Top. */
function activeSetupFace(project: Project): SetupFace {
  return activeFace(project)
}

/**
 * Why the active setup cannot cut a selection, or null when it can (issue
 * #946). A new operation joins the active setup, so its targets have to be
 * drawn on the face that setup turns up, or reach both stock faces. The rule
 * is `setupTargets.ts`'s — the same one the store enforces — so a selection
 * that passes here is never refused by `addOperation` for its face.
 */
export function activeSetupTargetHint(project: Project, featureIds: readonly string[]): string | null {
  const face = activeSetupFace(project)
  const rejected = judgeTargetsFromFace(project, { source: 'features', featureIds: [...featureIds] }, face)
    .filter((verdict) => verdict.status === 'rejected')
  if (rejected.length === 0) return null
  return camT(
    face === 'top' ? 'cam.hint.otherFaceFromTop' : face === 'bottom' ? 'cam.hint.otherFaceFromBottom' : 'cam.hint.otherFaceFromAround',
    { features: rejected.map((verdict) => verdict.featureName).join(', ') },
  )
}

function rotaryTargetHint(project: Project, operation: Operation): string | null {
  const target = operation.target
  // A rotary operation's target is the model itself, so "no target" and "no
  // imported model in the project" are the same refusal: say which rotary kind
  // needs the model, not the flat 3D-surface message (#1015).
  if (target.source !== 'features' || target.featureIds.length === 0) return rotaryNoModelHint(operation.kind)
  const features = resolveFeatureInstances(project, target.featureIds)
  if (features.length !== target.featureIds.length) return camT('cam.hint.featuresNotFound')
  const models = features.filter((feature) => feature.kind === 'stl' && feature.operation === 'model')
  // A closed Around region is a **filter** on a rotary target (#1096), exactly
  // as on the other Around operations, so it belongs in the target beside the
  // model rather than making the target wrong.
  const regions = features.filter((feature) => isRegion(feature))
  const onlyFilters = features.length === regions.length
  if (models.length === 0) return onlyFilters ? rotaryNoModelHint(operation.kind) : camT('cam.rotary.modelOnly')
  return regions.every((region) => region.authoringFace === 'around' && featureHasClosedGeometry(region))
    && features.length === models.length + regions.length
    ? null : camT('cam.rotary.modelOnly')
}

/**
 * The imported models a rotary operation can machine, in project order. The
 * model lives in the bar and only rotary operations target it, so the whole
 * project is the candidate set regardless of what is selected (issue #1015).
 */
function importedModelFeatures(project: Project): ResolvedSketchFeature[] {
  return resolveFeatureInstances(project)
    .filter((feature) => feature.kind === 'stl' && feature.operation === 'model')
}

function importedModelFeatureIds(project: Project): string[] {
  return importedModelFeatures(project).map((feature) => feature.id)
}

/** The per-kind hint for a rotary add-menu row when the project has no model. */
function rotaryNoModelHint(kind: OperationKind): string {
  return camT(kind === 'rotary_rough' ? 'cam.rotary.roughNoModel' : 'cam.rotary.finishNoModel')
}

/** Saved-operation refusals shown above the rotary operation's controls. */
export function rotaryOperationHint(project: Project, operation: Operation): string | null {
  if (!isRotaryOperationKind(operation.kind)) return null
  // A rotary operation belongs to a rotary project (issue #1028); outside one
  // it is kept, shown as what it is, and refused like a missing Around face.
  if (!aroundFeaturesActive(project)) return camT('cam.rotary.aroundRequired')
  // A rotary model lives in the bar, round or square (issue #1016 C2-U1): the
  // generated square-to-round target is a rotary model too. The string key is
  // unchanged and now means "no bar at all" (a block).
  if (!isBarStock(project.stock)) return camT('cam.rotary.roundStockRequired')
  if (operationFace(project, operation) !== 'around') return camT('cam.rotary.aroundRequired')
  const targetHint = rotaryTargetHint(project, operation)
  if (targetHint) return targetHint
  const tool = project.tools.find((candidate) => candidate.id === operation.toolRef)
  if (!tool) return camT('cam.operation.noTool')
  return tool.type === 'ball_endmill' || tool.type === 'flat_endmill' ? null : camT('cam.rotary.toolRequired')
}

export function getOperationAddHint(
  project: Project,
  selection: SelectionState,
  kind: OperationKind,
): string | null {
  if (isRotaryOperationKind(kind)) {
    if (!aroundFeaturesActive(project)) return camT('cam.rotary.aroundRequired')
    if (!isBarStock(project.stock)) return camT('cam.rotary.roundStockRequired')
    if (activeSetupFace(project) !== 'around') return camT('cam.rotary.aroundRequired')
    // The model lives in the bar and only rotary operations touch it, so these
    // rows do not depend on the selection (issue #1015): any imported model
    // makes them available, and the selection only narrows what Add targets.
    return importedModelFeatureIds(project).length > 0 ? null : rotaryNoModelHint(kind)
  }
  if (selection.selectedFeatureIds.length === 0) {
    return emptySelectionHint(kind)
  }

  // What the selection is comes first; which face it is on only matters for
  // a selection the operation could otherwise take.
  return operationSelectionHint(selection, kind, resolvedFeatureMap(project))
    ?? activeSetupTargetHint(project, selection.selectedFeatureIds)
}

/**
 * The selection half of {@link getOperationAddHint}: why `kind` cannot take
 * this selection at all, or null when it can.
 *
 * Separate because the face half is `activeSetupTargetHint`, and a caller
 * judging a feature from the face it was *not* authored on asks the two in a
 * different order than the CAM panel does (issue #1112 F2): the rotary rows
 * deliberately ignore the selection when Add creates them, so a feature list
 * built for one feature must still check that this feature is a model.
 */
export function operationSelectionHint(
  selection: SelectionState,
  kind: OperationKind,
  featureById: ResolvedFeatureMap,
): string | null {
  return getOperationAddHintWithMap(selection, kind, featureById)
}

function getOperationAddHintWithMap(
  selection: SelectionState,
  kind: OperationKind,
  featureById: ResolvedFeatureMap,
): string | null {
  if (isRotaryOperationKind(kind)) {
    const features = selection.selectedFeatureIds.map((id) => featureById.get(id))
    return features.length > 0 && features.every((feature) => feature?.kind === 'stl' && feature.operation === 'model')
      ? null : camT('cam.rotary.modelOnly')
  }
  // Construction geometry is sketch-only reference geometry — it can never be
  // an operation target, so any selection containing it is rejected up front
  // with one clear message (issue #199).
  if (selection.selectedFeatureIds.some((featureId) => {
    const feature = featureById.get(featureId)
    return feature !== undefined && isConstruction(feature)
  })) {
    return camT('cam.hint.construction')
  }

  if (kind === 'plasma_profile') {
    const features = selection.selectedFeatureIds.map((id) => featureById.get(id))
    return features.length > 0 && features.every((feature) => feature !== undefined
      && feature.kind !== 'stl' && ['add', 'subtract', 'line'].includes(feature.operation)
      && featureHasClosedGeometry(feature)) ? null : camT('cam.plasma.closedOnly')
  }

  if (kind === 'drilling') {
    const features = selection.selectedFeatureIds
      .map((featureId) => featureById.get(featureId))
      .filter((feature): feature is ResolvedSketchFeature => feature !== undefined)

    const machiningFeatures = features.filter(isMachinable)
    const regionFeatures = features.filter(isRegion)
    return machiningFeatures.length > 0
      && machiningFeatures.every((feature) => feature.kind === 'circle')
      && regionFeatures.every((feature) => featureHasClosedGeometry(feature))
      ? null
      : camT('cam.hint.drilling')
  }

  if (kind === 'follow_line') {
    const features = selection.selectedFeatureIds
      .map((featureId) => featureById.get(featureId))
      .filter((feature): feature is ResolvedSketchFeature => feature !== undefined)
    const machiningFeatures = features.filter(isMachinable)
    const regionFeatures = features.filter(isRegion)
    return machiningFeatures.length > 0 && regionFeatures.every((feature) => featureHasClosedGeometry(feature))
      ? null
      : camT('cam.hint.followLine')
  }

  if (kind === 'surface_clean') {
    const features = selection.selectedFeatureIds
      .map((featureId) => featureById.get(featureId))
      .filter((feature): feature is ResolvedSketchFeature => feature !== undefined)

    const machiningFeatures = features.filter(isMachinable)
    const regionFeatures = features.filter(isRegion)
    if (machiningFeatures.length === 0) {
      return camT('cam.hint.surfaceCleanNoFeature')
    }
    if (!machiningFeatures.every((feature) => feature.operation === 'add' || feature.operation === 'model')) {
      return camT('cam.hint.surfaceCleanWrongOp')
    }
    if (!regionFeatures.every((feature) => featureHasClosedGeometry(feature))) {
      return camT('cam.hint.regionNotClosed')
    }

    return machiningFeatures.every((feature) => featureHasClosedGeometry(feature))
      ? null
      : camT('cam.hint.surfaceCleanClosedOnly')
  }

  if (kind === 'v_carve' || kind === 'v_carve_medial') {
    const features = selection.selectedFeatureIds
      .map((featureId) => featureById.get(featureId))
      .filter((feature): feature is ResolvedSketchFeature => feature !== undefined)

    const machiningFeatures = features.filter(isMachinable)
    const regionFeatures = features.filter(isRegion)
    if (machiningFeatures.length === 0) {
      return camT('cam.hint.vCarveRequiresClosed', { kind: operationKindLabel(kind) })
    }
    if (!machiningFeatures.every((feature) => isVCarveCompatibleFeature(feature))) {
      return camT('cam.hint.vCarveWrongFeature', { kind: operationKindLabel(kind) })
    }
    if (!regionFeatures.every((feature) => featureHasClosedGeometry(feature))) {
      return camT('cam.hint.regionNotClosed')
    }

    return null
  }

  if (kind === 'rough_surface') {
    const features = selection.selectedFeatureIds
      .map((featureId) => featureById.get(featureId))
      .filter((feature): feature is ResolvedSketchFeature => feature !== undefined)

    if (features.length !== selection.selectedFeatureIds.length) {
      return camT('cam.hint.featuresNotFound')
    }

    const machiningFeatures = features.filter(isMachinable)
    const regionFeatures = features.filter(isRegion)
    const hasModel = machiningFeatures.some((f) => f.operation === 'model' && f.kind === 'stl')

    if (!hasModel) {
      return camT('cam.hint.roughSurfaceNoModel')
    }
    if (!regionFeatures.every((feature) => featureHasClosedGeometry(feature))) {
      return camT('cam.hint.regionNotClosed')
    }

    return null
  }

  if (kind === 'finish_surface' || kind === 'finish_surface_cleanup') {
    const features = selection.selectedFeatureIds
      .map((featureId) => featureById.get(featureId))
      .filter((feature): feature is ResolvedSketchFeature => feature !== undefined)

    if (features.length !== selection.selectedFeatureIds.length) {
      return camT('cam.hint.featuresNotFound')
    }

    const modelCount = features.filter((feature) => feature.operation === 'model' && feature.kind === 'stl').length
    const regionFeatures = features.filter((feature) => feature.operation === 'region')

    if (modelCount === 0) {
      return camT('cam.hint.finishSurfaceCount', { kind: operationKindLabel(kind) })
    }
    if (!regionFeatures.every((feature) => featureHasClosedGeometry(feature))) {
      return camT('cam.hint.regionNotClosed')
    }
    if (!features.every((feature) => (
      (feature.operation === 'model' && feature.kind === 'stl')
      || feature.operation === 'region'
    ))) {
      return camT('cam.hint.finishSurfaceWrong', { kind: operationKindLabel(kind) })
    }

    return null
  }

  const features = selection.selectedFeatureIds
    .map((featureId) => featureById.get(featureId))
    .filter((feature): feature is ResolvedSketchFeature => feature !== undefined)

  const wantsSubtract = kind === 'pocket' || kind === 'edge_route_inside'
  const expectedOperation = wantsSubtract ? 'subtract' : 'add'
  // Judged on the feature's shapes, not its own operation: an add text's
  // counters are subtracts an inside route or pocket cuts, and a subtract
  // text's islands are adds an outside route walks around (issue #861).
  const acceptsOperation = (feature: ResolvedSketchFeature) => (
    featureHasShapeWithOperation(feature, expectedOperation)
    || (kind === 'edge_route_outside' && feature.operation === 'model')
  )
  const machiningFeatures = features.filter(isMachinable)
  const regionFeatures = features.filter(isRegion)
  if (machiningFeatures.length === 0) {
    return wantsSubtract
      ? camT('cam.hint.noSubtractFeature')
      : kind === 'edge_route_outside'
        ? camT('cam.hint.noAddModelFeature')
        : camT('cam.hint.noAddFeature')
  }
  if (!machiningFeatures.every(acceptsOperation)) {
    return wantsSubtract
      ? camT('cam.hint.onlySubtract')
      : kind === 'edge_route_outside'
        ? camT('cam.hint.onlyAddModel')
        : camT('cam.hint.onlyAdd')
  }
  if (!regionFeatures.every((feature) => featureHasClosedGeometry(feature))) {
    return camT('cam.hint.regionNotClosed')
  }

  if (operationRequiresClosedProfiles(kind) && !machiningFeatures.every((feature) => featureHasClosedGeometry(feature))) {
    return camT('cam.hint.closedProfilesOnly', { kind: operationKindLabel(kind) })
  }

  return null
}

/**
 * The target an operation of `kind` would take from the current selection, or
 * `null` when the selection cannot be one. Validity is `getOperationAddHint`'s
 * alone — the CAM panel's Add button and "Use current selection" used to carry
 * their own copy of these rules, which drifted from it (issue #861). On top of
 * the hint, every selected id must still resolve: a target never carries an id
 * that names no feature.
 *
 * `requireSelection` is for the **update** route (an existing operation's "Use
 * current selection"): the rotary rows intentionally target every model with
 * nothing selected, which is right when adding an operation and a silent
 * target reset when editing one. The panel asks for a selection there, so a
 * stray click can never drop a region filter or a narrowed model set.
 *
 * `currentTarget` is the operation being updated. A selection that names only a
 * region has no model in it, and the rotary default would then add every
 * imported model back -- including one the user had unchecked (#1096 review,
 * P2). With the current target in hand the model half is kept instead.
 */
export function operationTargetFromSelection(
  project: Project,
  selection: SelectionState,
  kind: OperationKind,
  options: { requireSelection?: boolean; currentTarget?: OperationTarget } = {},
): OperationTarget | null {
  if (isRotaryOperationKind(kind)) {
    // The rotary rows do not depend on the selection (issue #1015): a selected
    // model narrows the target, otherwise every imported model in the project
    // is machined as one surface. A selected closed Around region is added as
    // a filter (#1096), the same way a region joins the other Around
    // operations' targets.
    if (getOperationAddHint(project, selection, kind) !== null) {
      return null
    }
    if (options.requireSelection && selection.selectedFeatureIds.length === 0) {
      return null
    }
    const models = importedModelFeatureIds(project)
    const selected = new Set(selection.selectedFeatureIds)
    const chosen = models.filter((id) => selected.has(id))
    // #1096 review (P2): adding a region must keep the current model choice.
    // Only a newly selected model replaces it; a region-only selection keeps
    // the model ids the operation already targets (filtered to models that
    // still exist), and only an operation with no usable model falls back to
    // every model.
    const currentModels = options.currentTarget?.source === 'features'
      ? options.currentTarget.featureIds.filter((id) => models.includes(id))
      : []
    const regionIds = resolveFeatureInstances(project, selection.selectedFeatureIds)
      .filter((feature) => isRegion(feature) && feature.authoringFace === 'around' && featureHasClosedGeometry(feature))
      .map((feature) => feature.id)
      .sort()
    const modelIds = chosen.length > 0 ? chosen : currentModels.length > 0 ? currentModels : models
    return { source: 'features', featureIds: [...modelIds, ...regionIds] }
  }

  if (selection.selectedFeatureIds.length === 0) {
    return null
  }

  const features = resolveFeatureInstances(project, selection.selectedFeatureIds)
  if (features.length !== selection.selectedFeatureIds.length) {
    return null
  }

  return getOperationAddHint(project, selection, kind) === null
    ? { source: 'features', featureIds: features.map((feature) => feature.id) }
    : null
}

/**
 * Which half of the quick-operation menu an operation belongs to. `'3d'` is the
 * set that machines an imported model surface; `'2d'` is everything driven by a
 * sketch profile. Note that `edge_route_outside` and `surface_clean` accept a
 * model feature as a target but are still 2.5D contour/facing passes, so they
 * stay in the 2D group.
 */
export type QuickOperationGroup = '2d' | '3d'

/**
 * Group per operation kind. Deliberately an exhaustive `Record` rather than a
 * predicate: a new `OperationKind` fails to compile until it is classified,
 * instead of silently defaulting into the 2D half of the menu.
 */
const QUICK_OPERATION_GROUP: Record<OperationKind, QuickOperationGroup> = {
  plasma_profile: '2d',
  pocket: '2d',
  edge_route_inside: '2d',
  edge_route_outside: '2d',
  v_carve: '2d',
  v_carve_medial: '2d',
  surface_clean: '2d',
  follow_line: '2d',
  drilling: '2d',
  rotary_rough: '3d',
  rotary_finish: '3d',
  rough_surface: '3d',
  finish_surface: '3d',
  finish_surface_cleanup: '3d',
}

/** The 2D/3D group an operation kind belongs to in the quick-operation menu. */
export function quickOperationGroup(kind: OperationKind): QuickOperationGroup {
  return QUICK_OPERATION_GROUP[kind]
}

/** A machining operation that can be created directly from a single feature. */
export interface QuickOperation {
  kind: OperationKind | 'flat_bottom_v_carve'
  pass: OperationPass
  label: string
  group: QuickOperationGroup
}

/**
 * Operation kinds offered as feature-local quick actions, in menu order.
 * Each is filtered through `getOperationAddHint` for the specific feature, so
 * only the kinds that are actually valid for that feature are surfaced.
 */
const QUICK_OPERATION_KINDS: OperationKind[] = [
  'pocket',
  'edge_route_inside',
  'edge_route_outside',
  'v_carve',
  'v_carve_medial',
  'surface_clean',
  'follow_line',
  'drilling',
  'plasma_profile',
  'rough_surface',
  'finish_surface',
  'finish_surface_cleanup',
]

/**
 * Friendly "Create …" label for a quick-operation menu entry.
 *
 * One key per kind rather than a `Create {name}` template over
 * `operationKindLabel()`: French needs article and gender agreement ("Créer
 * *une* ébauche" vs "Créer *un* nettoyage"), which a single template cannot
 * produce. The duplication is deliberate — do not collapse it.
 *
 * The three 3D kinds reuse the CAM panel's `cam.opLabel.*` names verbatim so an
 * operation is called the same thing wherever it is created (issue #398).
 */
export function quickOperationLabel(kind: OperationKind): string {
  switch (kind) {
    case 'pocket':
      return camT('cam.quickOp.pocket')
    case 'edge_route_inside':
      return camT('cam.quickOp.edgeRouteInside')
    case 'edge_route_outside':
      return camT('cam.quickOp.edgeRouteOutside')
    case 'v_carve':
      return camT('cam.quickOp.vCarve')
    case 'v_carve_medial':
      return camT('cam.quickOp.vCarveMedial')
    case 'surface_clean':
      return camT('cam.quickOp.surfaceClean')
    case 'follow_line':
      return camT('cam.quickOp.followLine')
    case 'drilling':
      return camT('cam.quickOp.drilling')
    case 'plasma_profile':
      return camT('cam.quickOp.plasmaProfile')
    case 'rotary_rough':
      return camT('cam.opLabel.rotaryRough')
    case 'rotary_finish':
      return camT('cam.opLabel.rotaryFinish')
    case 'rough_surface':
      return camT('cam.quickOp.roughSurface')
    case 'finish_surface':
      return camT('cam.quickOp.finishSurface')
    case 'finish_surface_cleanup':
      return camT('cam.quickOp.finishSurfaceCleanup')
    default:
      return camT('cam.quickOp.pocket')
  }
}

/**
 * Builds the selection state that represents a single feature, matching what
 * the tree/canvas produce when exactly that feature is selected. Used to run a
 * feature through `getOperationAddHint` without touching the live selection.
 */
export function singleFeatureSelection(featureId: string): SelectionState {
  return {
    mode: 'feature',
    selectedFeatureId: featureId,
    selectedFeatureIds: [featureId],
    selectedTabIds: [],
    selectedClampIds: [],
    selectedNode: null,
    hoveredFeatureId: null,
    sketchEditTool: null,
    activeControl: null,
  }
}

/**
 * Returns the machining operations that can be created directly from a single
 * feature, using the same validity rules as the CAM panel. A kind is included
 * only when `getOperationAddHint` reports it valid (hint === null) for that
 * feature on its own. Each entry carries the default pass (`rough`, matching
 * the CAM panel's single-add behaviour), a friendly menu label, and its 2D/3D
 * group. `QUICK_OPERATION_KINDS` lists the 2D kinds first, so the returned
 * array is already grouped — the menu renders it in order.
 */
export function flatBottomVCarveAvailable(project: Project, target: OperationTarget, mode: MachineMode): boolean {
  return showsMillingAuthoring(mode) && isFlatBottomVCarveTarget(project, target)
    && targetAllowedInSetup(project, target, project.activeSetupId, 'pocket')
}

export function insertFlatBottomQuickOperation(
  operations: QuickOperation[], project: Project, featureId: string, mode: MachineMode,
): QuickOperation[] {
  if (!flatBottomVCarveAvailable(project, { source: 'features', featureIds: [featureId] }, mode)) return operations
  const medial = operations.findIndex(({ kind }) => kind === 'v_carve_medial')
  const first3D = operations.findIndex(({ group }) => group === '3d')
  const at = medial >= 0 ? medial + 1 : first3D >= 0 ? first3D : operations.length
  return operations.toSpliced(at, 0, {
    kind: 'flat_bottom_v_carve', pass: 'rough', label: camT('cam.opDesc.flatBottomVCarve.title'), group: '2d',
  })
}

export function validQuickOperationsForFeature(project: Project, featureId: string): QuickOperation[] {
  const featureById = resolvedFeatureMap(project)
  const feature = featureById.get(featureId)
  if (!feature) {
    return []
  }

  // A feature the active setup cannot reach has no quick operation at all.
  if (activeSetupTargetHint(project, [featureId]) !== null) {
    return []
  }

  const selection = singleFeatureSelection(featureId)
  const mode = machineMode(project)
  const operations = QUICK_OPERATION_KINDS
    // The menu follows the machine exactly as the CAM panel's Add menu does:
    // plasma mode offers only the plasma cut, router mode only the milling
    // family. A kind the machine cannot add is dropped rather than shown
    // disabled — the Add menu is where that explanation lives (issue #960).
    .filter((kind) => operationOffer(mode, kind) === 'available')
    .filter((kind) => getOperationAddHintWithMap(selection, kind, featureById) === null)
    .map((kind) => ({
      kind,
      pass: 'rough' as OperationPass,
      label: quickOperationLabel(kind),
      group: quickOperationGroup(kind),
    }))
  return insertFlatBottomQuickOperation(operations, project, featureId, mode)
}

/**
 * The rotary kinds "Add to <face>" offers for the setup face in view, before
 * the machine filter and before validity. A model lives in the bar and only
 * rotary operations target it, so they are offered on Around alone — never on
 * Top or Bottom (issue #1015) — and only in a rotary project (issue #1028),
 * which is the only type with an Around face to offer them on. Every other
 * kind is offered on every face.
 */
export function rotaryAddKindsForFace(project: Project, face: SetupFace): OperationKind[] {
  return aroundFeaturesActive(project) && face === 'around' ? ['rotary_rough', 'rotary_finish'] : []
}

function compatibleFeatureIdsForOperationWithMap(
  project: Project,
  kind: OperationKind,
  featureById: ResolvedFeatureMap,
): string[] {
  const face = activeSetupFace(project)
  if (isRotaryOperationKind(kind)) {
    // Every imported model is a candidate whatever is selected: the model
    // lives in the bar, not on a face (issue #1015).
    return importedModelFeatureIds(project)
  }
  return project.features
    .filter((feature) => getOperationAddHintWithMap(
      singleFeatureSelection(feature.id),
      kind,
      featureById,
    ) === null)
    // Only what the active setup may target: the highlight and "Select all"
    // must not offer a feature the store would refuse (issue #946).
    .filter((feature) => featureReachableFromFace(project, feature, face))
    .map((feature) => feature.id)
}

/**
 * Returns the ids of the features an operation kind could act on, using the
 * same validity rules as the CAM panel (a feature is compatible when
 * `getOperationAddHint` reports it valid on its own). Drives the A1.3 canvas
 * highlight that shows "what would this operation operate on?" while an
 * operation is armed in the "Add operation" menu.
 */
export function compatibleFeatureIdsForOperation(project: Project, kind: OperationKind): string[] {
  const featureById = resolvedFeatureMap(project)
  return compatibleFeatureIdsForOperationWithMap(project, kind, featureById)
}

/**
 * Returns the feature ids the "Select all" affordance in the "Add operation"
 * menu should select for an operation kind, or an empty list when the
 * affordance should not be offered. The ids are the individually compatible
 * features (`compatibleFeatureIdsForOperation`), but only when selecting them
 * all together is itself a valid selection for the kind — e.g. 3D Surface
 * finish accepts exactly one model, so with two compatible models there is no
 * unambiguous "all" to select.
 */
export function selectAllCompatibleFeatureIds(project: Project, kind: OperationKind): string[] {
  const featureById = resolvedFeatureMap(project)
  const featureIds = compatibleFeatureIdsForOperationWithMap(project, kind, featureById)
  if (featureIds.length === 0) {
    return []
  }
  const selection: SelectionState = {
    mode: 'feature',
    selectedFeatureId: featureIds[0],
    selectedFeatureIds: featureIds,
    selectedTabIds: [],
    selectedClampIds: [],
    selectedNode: null,
    hoveredFeatureId: null,
    sketchEditTool: null,
    activeControl: null,
  }
  return getOperationAddHintWithMap(selection, kind, featureById) === null ? featureIds : []
}

/**
 * True when an operation's target list includes at least one `region` feature.
 * Used by the CAM panel (A1.4) to show a plain-language note clarifying that a
 * region limits where the operation may cut rather than being machined itself.
 */
export function operationTargetsRegion(project: Project, operation: Operation): boolean {
  if (operation.target.source !== 'features') {
    return false
  }
  const featureById = resolvedFeatureMap(project)
  return operation.target.featureIds.some((featureId) =>
    featureById.get(featureId)?.operation === 'region')
}
