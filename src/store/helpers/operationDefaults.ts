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

import { effectiveToolTipRadius } from '../../taperedBallGeometry'
import { sameToolPresets, toolDefaultStepover } from '../../toolPresets'
import { featureHasClosedGeometry, featureHasShapeWithOperation } from '../../text'
import { convertLength } from '../../utils/units'
import { spacingToScallopHeight } from '../../engine/toolpaths/scallopHeight'
import { roundScallopHeight } from '../../utils/scallopHeightFormat'
import { defaultRetractOffset, defaultTool, isRotaryOperationKind } from '../../types/project'
import { isConstruction, isMachinable, isRegion, sectionForOperation } from './featureRoles'
import { isVCarveCompatibleFeature } from './vcarveTargets'
import { resolveProject } from './resolveFeatures'
import type { ResolvedProject } from './resolveFeatures'
import { toolInUnits } from '../../engine/operations/toolSelection'
import { samePlasmaParameters } from '../../toolPolicy'
import { FLUTES_CANNED_KIND, THREAD_CANNED_KIND } from '../../cannedShapes/generators/kinds'
import { normalizeFlutesCannedParams } from '../../cannedShapes/generators/flutes'
import { normalizeThreadCannedParams } from '../../cannedShapes/generators/thread'
import type {
  FeatureOperation,
  Operation,
  OperationKind,
  OperationPass,
  OperationTarget,
  Project,
  Tool,
} from '../../types/project'

export function folderIdForOperation(project: Project, folderId: string | null, operation: FeatureOperation | undefined): string | null {
  if (!folderId) return null
  const folder = project.featureFolders.find((entry) => entry.id === folderId) ?? null
  if (!folder) return null
  const folderSection = folder.section ?? 'features'
  return folderSection === sectionForOperation(operation) ? folderId : null
}

/**
 * Per-feature folder assignment for a bulk "move these features to folder X"
 * — each feature keeps the folder only when it matches its own tree section,
 * otherwise it falls back to that section's root (null).
 */
export function resolveFolderAssignments(authoritativeProject: Project, featureIds: string[], folderId: string | null): Map<string, string | null> {
  const project = resolveProject(authoritativeProject)
  return new Map(featureIds.map((id) => {
    const feature = project.features.find((entry) => entry.id === id)
    return [id, folderIdForOperation(authoritativeProject, folderId, feature?.operation)] as const
  }))
}

export function toolMatchesTemplate(existingTool: Tool, candidate: Omit<Tool, 'id'>): boolean {
  if (existingTool.type === 'plasma' || candidate.type === 'plasma') return samePlasmaParameters(existingTool, candidate)
  return (
    existingTool.name === candidate.name
    && existingTool.units === candidate.units
    && existingTool.type === candidate.type
    && existingTool.diameter === candidate.diameter
    && existingTool.cornerRadius === candidate.cornerRadius
    && existingTool.tipRadius === candidate.tipRadius
    && existingTool.taperAngle === candidate.taperAngle
    && existingTool.cuttingLength === candidate.cuttingLength
    && existingTool.vBitAngle === candidate.vBitAngle
    && existingTool.flutes === candidate.flutes
    && existingTool.material === candidate.material
    && existingTool.defaultRpm === candidate.defaultRpm
    && existingTool.defaultFeed === candidate.defaultFeed
    && existingTool.defaultPlungeFeed === candidate.defaultPlungeFeed
    && existingTool.defaultStepdown === candidate.defaultStepdown
    && existingTool.defaultStepover === candidate.defaultStepover
    && sameToolPresets(existingTool.presets, candidate.presets)
  )
}

export function toolMatchesImportedDefinition(existingTool: Tool, candidate: Omit<Tool, 'id'>): boolean {
  return toolMatchesTemplate(existingTool, candidate)
    && existingTool.number === candidate.number
    && (existingTool.type === 'plasma' || existingTool.maxCutDepth === candidate.maxCutDepth)
}

export function operationKindLabel(kind: OperationKind): string {
  switch (kind) {
    case 'plasma_profile':
      return 'Plasma through-cut'
    case 'pocket':
      return 'Pocket'
    case 'v_carve':
      return 'V-carve offset'
    case 'v_carve_medial':
      return 'V-carve medial'
    case 'edge_route_inside':
      return 'Edge route inside'
    case 'edge_route_outside':
      return 'Edge route outside'
    case 'surface_clean':
      return 'Surface clean'
    case 'rotary_rough':
      return 'Rotary rough'
    case 'rotary_finish':
      return 'Rotary finish'
    case 'rough_surface':
      return '3D surface rough'
    case 'finish_surface':
      return '3D surface finish'
    case 'finish_surface_cleanup':
      return '3D surface cleanup'
    case 'follow_line':
      return 'Engrave'
    case 'drilling':
      return 'Drill'
  }
}

export function isOperationTargetValid(authoritativeProject: Project, kind: OperationKind, target: OperationTarget): boolean {
  return isOperationTargetValidResolved(resolveProject(authoritativeProject), kind, target)
}

/**
 * The target rule against an already-resolved project. Callers that ask the
 * same question for several targets of one project — the Cuts list's remove ×
 * is one per row — resolve the features once instead of once per row.
 */
export function isOperationTargetValidResolved(project: ResolvedProject, kind: OperationKind, target: OperationTarget): boolean {
  // Construction geometry is sketch-only reference geometry — it can never be
  // an operation target (issue #199). One guard covers every kind below.
  if (target.source === 'features' && target.featureIds.some((featureId) => {
    const feature = project.features.find((entry) => entry.id === featureId)
    return feature !== undefined && isConstruction(feature)
  })) {
    return false
  }

  if (isRotaryOperationKind(kind)) {
    if (target.source !== 'features' || target.featureIds.length === 0) return false
    const features = target.featureIds.flatMap((id) => {
      const feature = project.features.find((entry) => entry.id === id)
      return feature ? [feature] : []
    })
    if (features.length !== target.featureIds.length) return false
    const models = features.filter((feature) => feature.kind === 'stl' && feature.operation === 'model')
    const regions = features.filter((feature) => isRegion(feature))
    // A rotary operation always machines at least one imported model, and may
    // carry closed Around regions as filters (#1096) -- the same mask the 2.5D
    // Around operations accept, drawn in the sheet's own coordinates. Anything
    // else is not a rotary target.
    return models.length > 0
      && regions.every((region) => region.authoringFace === 'around' && featureHasClosedGeometry(region))
      && features.length === models.length + regions.length
  }

  if (kind === 'plasma_profile') {
    return target.source === 'features' && target.featureIds.length > 0
      && target.featureIds.every((id) => {
        const feature = project.features.find((entry) => entry.id === id)
        return feature !== undefined && feature.kind !== 'stl'
          && ['add', 'subtract', 'line'].includes(feature.operation)
          && featureHasClosedGeometry(feature)
      })
  }

  if (kind === 'drilling') {
    if (target.source !== 'features' || target.featureIds.length === 0) {
      return false
    }

    const features = target.featureIds
      .map((featureId) => project.features.find((feature) => feature.id === featureId) ?? null)
      .filter((feature) => feature !== null)

    if (features.length !== target.featureIds.length) {
      return false
    }

    const machiningFeatures = features.filter(isMachinable)
    const regionFeatures = features.filter(isRegion)
    return machiningFeatures.length > 0
      && machiningFeatures.every((feature) => feature.kind === 'circle')
      && regionFeatures.every((feature) => feature.sketch.profile.closed)
  }

  if (kind === 'follow_line') {
    if (target.source !== 'features' || target.featureIds.length === 0) {
      return false
    }

    const features = target.featureIds
      .map((featureId) => project.features.find((feature) => feature.id === featureId) ?? null)
      .filter((feature) => feature !== null)

    const machiningFeatures = features.filter(isMachinable)
    const regionFeatures = features.filter(isRegion)
    return features.length === target.featureIds.length
      && machiningFeatures.length > 0
      && regionFeatures.every((feature) => feature.sketch.profile.closed)
  }

  if (kind === 'surface_clean') {
    if (target.source !== 'features' || target.featureIds.length === 0) {
      return false
    }

    const features = target.featureIds
      .map((featureId) => project.features.find((feature) => feature.id === featureId) ?? null)
      .filter((feature) => feature !== null)

    if (features.length !== target.featureIds.length) {
      return false
    }

    const machiningFeatures = features.filter(isMachinable)
    const regionFeatures = features.filter(isRegion)
    return machiningFeatures.length > 0
      && machiningFeatures.every((feature) => (feature.operation === 'add' || feature.operation === 'model') && feature.sketch.profile.closed)
      && regionFeatures.every((feature) => feature.sketch.profile.closed)
  }

  if (kind === 'finish_surface' || kind === 'finish_surface_cleanup') {
    if (target.source !== 'features' || target.featureIds.length === 0) {
      return false
    }

    const features = target.featureIds
      .map((featureId) => project.features.find((feature) => feature.id === featureId) ?? null)
      .filter((feature) => feature !== null)

    if (features.length !== target.featureIds.length) {
      return false
    }

    const modelCount = features.filter((f) => f.operation === 'model' && f.kind === 'stl').length
    const allValid = features.every((f) =>
      (f.operation === 'model' && f.kind === 'stl') ||
      (f.operation === 'region' && f.sketch.profile.closed)
    )

    // Several models are finished as one surface (issue #934).
    if (modelCount === 0) return false
    if (!allValid) return false
    return true
  }

  if (kind === 'rough_surface') {
    if (target.source !== 'features' || target.featureIds.length === 0) {
      return false
    }

    const features = target.featureIds
      .map((featureId) => project.features.find((feature) => feature.id === featureId) ?? null)
      .filter((feature) => feature !== null)

    if (features.length !== target.featureIds.length) {
      return false
    }

    const machiningFeatures = features.filter(isMachinable)
    const regionFeatures = features.filter(isRegion)
    return machiningFeatures.some((feature) => feature.operation === 'model' && feature.kind === 'stl')
      && regionFeatures.every((feature) => feature.sketch.profile.closed)
  }

  if (kind === 'v_carve' || kind === 'v_carve_medial') {
    if (target.source !== 'features' || target.featureIds.length === 0) {
      return false
    }

    const features = target.featureIds
      .map((featureId) => project.features.find((feature) => feature.id === featureId) ?? null)
      .filter((feature) => feature !== null)

    if (features.length !== target.featureIds.length) {
      return false
    }

    const machiningFeatures = features.filter(isMachinable)
    const regionFeatures = features.filter(isRegion)
    return machiningFeatures.length > 0
      && machiningFeatures.every((feature) => isVCarveCompatibleFeature(feature))
      && regionFeatures.every((feature) => featureHasClosedGeometry(feature))
  }

  if (target.source !== 'features' || target.featureIds.length === 0) {
    return false
  }

  const features = target.featureIds
    .map((featureId) => project.features.find((feature) => feature.id === featureId) ?? null)
    .filter((feature) => feature !== null)

  if (features.length !== target.featureIds.length) {
    return false
  }

  if (kind === 'pocket' || kind === 'edge_route_inside') {
    const machiningFeatures = features.filter(isMachinable)
    const regionFeatures = features.filter(isRegion)
    return machiningFeatures.length > 0
      && machiningFeatures.every((feature) => featureHasShapeWithOperation(feature, 'subtract') && feature.sketch.profile.closed)
      && regionFeatures.every((feature) => feature.sketch.profile.closed)
  }

  const machiningFeatures = features.filter(isMachinable)
  const regionFeatures = features.filter(isRegion)
  return machiningFeatures.length > 0
    && machiningFeatures.every((feature) => (featureHasShapeWithOperation(feature, 'add') || feature.operation === 'model') && feature.sketch.profile.closed)
    && regionFeatures.every((feature) => feature.sketch.profile.closed)
}

/**
 * The depth a Follow line on canned Thread/Flutes must cut: the feature's own
 * stored depth (decision 3, #1112). The old one-shot command wrote it straight
 * onto the operation (`carveDepth: input.depth`); a Follow line added later
 * through Add, Use current selection, Add to operation or CAM Plan has no
 * dialog to inherit from, so it reads the same parameter instead of today's
 * 1 mm default.
 *
 * The rule applies only when **every** target is a canned Thread or Flutes.
 * A target set with any other feature keeps the operation's depth as it is,
 * because such a target has no pattern depth to name.
 *
 * Several canned patterns may carry different depths while the operation has
 * only one cutting depth. Take the deepest: the shallower value would leave
 * the deeper thread/flute uncut, and one `carveDepth` cannot satisfy both.
 */
export function cannedPatternCarveDepth(project: Project, target: OperationTarget): number | null {
  if (target.source !== 'features' || target.featureIds.length === 0) return null
  let deepest: number | null = null
  for (const featureId of target.featureIds) {
    const feature = project.features.find((entry) => entry.id === featureId)
    const canned = feature ? project.featureDefinitions[feature.definitionId]?.canned : null
    let depth: number
    if (canned?.kind === THREAD_CANNED_KIND) {
      const params = normalizeThreadCannedParams(canned.params)
      if (!params) return null
      depth = params.depth
    } else if (canned?.kind === FLUTES_CANNED_KIND) {
      const params = normalizeFlutesCannedParams(canned.params)
      if (!params) return null
      depth = params.depth
    } else {
      return null
    }
    deepest = deepest === null ? depth : Math.max(deepest, depth)
  }
  return deepest
}

/**
 * Apply the canned-pattern depth rule to a Follow line whose target set just
 * changed. Kept beside the rule itself so every target-setting path —
 * `updateOperation` and new-operation creation — reads the same rule, not a
 * per-UI handler. A non-Follow-line operation, or a target set with any other
 * feature, is returned unchanged.
 */
export function withCannedPatternTargetDepth(project: Project, operation: Operation): Operation {
  if (operation.kind !== 'follow_line') return operation
  const depth = cannedPatternCarveDepth(project, operation.target)
  if (depth === null) return operation
  return { ...operation, carveDepth: depth, maxCarveDepth: depth }
}

export function defaultOperationName(kind: OperationKind, pass: OperationPass, operations: Operation[]): string {
  const baseName = kind === 'plasma_profile' || kind === 'follow_line' || kind === 'v_carve' || kind === 'v_carve_medial' || kind === 'drilling' || kind === 'rough_surface' || kind === 'finish_surface'
    || kind === 'finish_surface_cleanup' || isRotaryOperationKind(kind)
    ? operationKindLabel(kind)
    : `${operationKindLabel(kind)} ${pass === 'rough' ? 'Rough' : 'Finish'}`
  if (!operations.some((operation) => operation.name === baseName)) {
    return baseName
  }

  let index = 2
  while (operations.some((operation) => operation.name === `${baseName} ${index}`)) {
    index += 1
  }
  return `${baseName} ${index}`
}

function toolTipDiameter(tool: Tool): number {
  return effectiveToolTipRadius({ radius: tool.diameter / 2, tipRadius: tool.tipRadius, type: tool.type }) * 2
}

function defaultWaterlineMicroStepover(tool: Tool): number {
  return Math.max(0, tool.defaultStepover * toolTipDiameter(tool))
}

export function defaultOperationForTarget(
  project: Project,
  kind: OperationKind,
  pass: OperationPass,
  target: OperationTarget,
  index: number,
  resolved?: { tool: Tool; toolRef: string | null },
): Operation {
  if (isRotaryOperationKind(kind)) pass = kind === 'rotary_rough' ? 'rough' : 'finish'
  // The fallback cutter is in the project's units too (issue #1132): an
  // automatic pick never crosses the unit systems, so a project holding only
  // other-unit tools falls back to `defaultTool` instead of them.
  const firstTool = project.tools.find((candidate) =>
    toolInUnits(candidate, project.meta.units)
    && (kind === 'plasma_profile' ? candidate.type === 'plasma' : candidate.type !== 'plasma'),
  )
  const tool = resolved?.tool ?? firstTool ?? defaultTool(project.meta.units, 1)
  const toolRef = resolved ? resolved.toolRef : (firstTool?.id ?? null)

  const isVCarve = kind === 'v_carve' || kind === 'v_carve_medial'
  const cannedCarveDepth = kind === 'follow_line' ? cannedPatternCarveDepth(project, target) : null
  const isRoughEdge = pass === 'rough' && (kind === 'edge_route_inside' || kind === 'edge_route_outside')
  const isEdge = kind === 'edge_route_inside' || kind === 'edge_route_outside'
  const vCarveMaxDepth = tool.maxCutDepth > 0
    ? tool.maxCutDepth
    : (project.stock.thickness > 0 ? project.stock.thickness : convertLength(1, 'mm', project.meta.units))
  const finishTipDiameter = toolTipDiameter(tool)

  return {
    id: `op${index + 1}`,
    name: defaultOperationName(kind, pass, project.operations),
    description: '',
    kind,
    pass,
    enabled: true,
    showToolpath: true,
    debugToolpath: false,
    target,
    toolRef,
    stepdown: kind === 'finish_surface_cleanup'
      ? convertLength(1, 'mm', project.meta.units)
      : tool.defaultStepdown,
    stepover: toolDefaultStepover(tool),
    feed: kind === 'plasma_profile' ? convertLength(tool.defaultFeed, tool.units, project.meta.units) : tool.defaultFeed,
    // A plasma tool's plunge feed is its drop feed (#983) and follows the same
    // tool-units -> project-units conversion as the cut feed above: a tool the
    // operator switched to another unit must not seed an operation in the wrong
    // scale. The operation's own zero still falls back to the tool at export.
    plungeFeed: kind === 'plasma_profile' ? convertLength(tool.defaultPlungeFeed, tool.units, project.meta.units) : tool.defaultPlungeFeed,
    rpm: tool.defaultRpm,
    pocketPattern: kind === 'finish_surface' || kind === 'finish_surface_cleanup' ? 'parallel' : 'offset',
    pocketAngle: 0,
    ...(kind === 'plasma_profile' ? { plasmaSide: 'auto' as const, plasmaReverseDirection: false, plasmaLeadIn: 'arc' as const, plasmaLeadOut: 'line' as const } : {}),
    ...(isEdge ? { edgeStrategy: 'contour' as const } : {}),
    ...(kind === 'follow_line' ? { carveStrategy: 'direct' as const } : {}),
    // trochoidalCutWidth and trochoidalAdvance are deliberately NOT seeded.
    // Left undefined they resolve against the operation's current tool
    // (1.5 x D and 0.1 x D) everywhere they are read, so assigning a different
    // cutter re-derives the channel. Writing a value here would pin it to
    // whichever tool happened to be selected when the operation was created.
    // Both fields are shared between edge routing and engraving: a trochoidal
    // Engrave operation resolves them from its own tool, and an undefined
    // value at creation means the same re-derivation safety applies there too.
    ...(isRoughEdge ? {
      entryStrategy: 'helix' as const,
      entryRampAngle: 5,
    } : {}),
    // Issue #498 S7: 60 rather than 100 so a newly created pocket gets the
    // slot-feed reduction by default. Saved projects are unaffected — nothing
    // backfills this field on load.
    pocketSlotFeedPercent: 60,
    // Defaults to the shipped binary slot-feed rule; 'engagement' is opt-in.
    pocketFeedReduction: 'slots_only',
    roundOutsideCorners: true,
    // Tangential ring-to-ring links (issue #545), on like roundOutsideCorners.
    // The S may sweep material the straight link did not, so the domain gate
    // verifies it; the fallback is the straight link, so no explicit opt-in
    // is needed for the default to be safe.
    roundLinkCorners: true,
    // Off by default. Relief changes the cut geometry of the corner, so it is
    // always an explicit choice — unlike roundOutsideCorners, which only
    // affects how the tool travels through a corner it already cleared.
    cornerRelief: 'none',
    ...(isRotaryOperationKind(kind) ? { rotaryChuckSupport: 0, rotaryTailSupport: 0 } : {}),
    stockToLeaveRadial: 0,
    stockToLeaveAxial: 0,
    finishWalls: true,
    finishFloor: true,
    carveDepth: cannedCarveDepth ?? convertLength(1, 'mm', project.meta.units),
    maxCarveDepth: isVCarve ? vCarveMaxDepth : (cannedCarveDepth ?? convertLength(1, 'mm', project.meta.units)),
    cutDirection: 'conventional',
    machiningOrder: 'feature_first',
    // Rounded before it is stored (#893): the field shows the stored value as
    // is, so an unrounded default would read 0.0008051866.
    finishScallopHeight: kind === 'finish_surface' && (tool.type === 'ball_endmill' || tool.type === 'tapered_ball_endmill')
      ? roundScallopHeight(spacingToScallopHeight(finishTipDiameter / 2, tool.defaultStepover * finishTipDiameter) ?? 0, project.meta.units)
      : 0,
    waterlineAdaptiveRefinement: true,
    waterlineMicroStepover: defaultWaterlineMicroStepover(tool),
    waterlineRefinementThreshold: 0,
    waterlineMaxRingsPerBand: 0,
    waterlineTipStepdown: 0,
    arcFittingEnabled: true,
    ...(kind === 'drilling' ? {
      drillType: 'simple' as const,
      peckDepth: convertLength(2, 'mm', project.meta.units),
      dwellTime: 0.5,
      // Seeded like peckDepth and dwellTime: inert until the matching drill type
      // is chosen, so switching to Countersink starts from a usable M3-head
      // diameter instead of a zero that only produces a warning.
      countersinkDiameter: convertLength(6, 'mm', project.meta.units),
      // A plain offset above the material surface since format 3.1 (issue #481).
      retractHeight: defaultRetractOffset(project.meta.units),
    } : {}),
  }
}

export function fallbackOperationTarget(authoritativeProject: Project, kind: OperationKind): OperationTarget {
  if (kind === 'plasma_profile') return { source: 'features', featureIds: [] }
  if (isRotaryOperationKind(kind)) {
    // The same rule validity, the adapter and the setup target judge enforce: an
    // imported model marked `operation: 'model'`. A plain `stl` feature (an
    // imported silhouette used as a 2D shape) is not a rotary target (#1015).
    return { source: 'features', featureIds: authoritativeProject.features.filter((feature) => {
      const definition = authoritativeProject.featureDefinitions[feature.definitionId]
      return definition?.kind === 'stl' && definition.operation === 'model'
    }).map((feature) => feature.id) }
  }
  const project = resolveProject(authoritativeProject)
  if (kind === 'drilling') {
    const firstCircle = project.features.find((feature) => feature.kind === 'circle')
    return firstCircle
      ? { source: 'features', featureIds: [firstCircle.id] }
      : { source: 'stock' }
  }

  if (kind === 'follow_line') {
    const firstFeature = project.features.find(isMachinable)
    return firstFeature
      ? { source: 'features', featureIds: [firstFeature.id] }
      : { source: 'stock' }
  }

  if (kind === 'v_carve' || kind === 'v_carve_medial') {
    const firstCompatibleFeature = project.features.find((feature) => isVCarveCompatibleFeature(feature))
    return firstCompatibleFeature
      ? { source: 'features', featureIds: [firstCompatibleFeature.id] }
      : { source: 'stock' }
  }

  if (kind === 'finish_surface' || kind === 'finish_surface_cleanup') {
    const modelFeature = project.features.find((feature) => feature.operation === 'model' && feature.kind === 'stl')
    if (modelFeature) {
      const regionFeature = project.features.find((feature) => feature.operation === 'region' && feature.sketch.profile.closed)
      if (regionFeature) {
        return { source: 'features', featureIds: [modelFeature.id, regionFeature.id] }
      }
      return { source: 'features', featureIds: [modelFeature.id] }
    }
  }

  if (kind === 'rough_surface') {
    const modelFeature = project.features.find((feature) => feature.operation === 'model' && feature.kind === 'stl')
    if (modelFeature) {
      const regionFeature = project.features.find((feature) => feature.operation === 'region' && feature.sketch.profile.closed)
      if (regionFeature) {
        return { source: 'features', featureIds: [modelFeature.id, regionFeature.id] }
      }
      return { source: 'features', featureIds: [modelFeature.id] }
    }
  }

  if (kind === 'surface_clean' || kind === 'edge_route_outside') {
    const firstAddOrModelFeature = project.features.find((feature) => (
      (feature.operation === 'add' || (kind === 'edge_route_outside' && feature.operation === 'model'))
      && feature.sketch.profile.closed
    ))
    if (firstAddOrModelFeature) {
      return { source: 'features', featureIds: [firstAddOrModelFeature.id] }
    }
  }

  if (kind === 'pocket' || kind === 'edge_route_inside') {
    const firstSubtractFeature = project.features.find((feature) => feature.operation === 'subtract' && feature.sketch.profile.closed)
    if (firstSubtractFeature) {
      return { source: 'features', featureIds: [firstSubtractFeature.id] }
    }
  }

  const firstFeature = project.features.find((feature) => isMachinable(feature) && feature.sketch.profile.closed)
  return firstFeature
    ? { source: 'features', featureIds: [firstFeature.id] }
    : { source: 'stock' }
}
