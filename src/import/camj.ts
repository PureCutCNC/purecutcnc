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

import { operationChainPrefix } from '../engine/operations/operationChains'
import { withCompatibleOperationTool } from '../toolPolicy'
import {
  defaultOrigin,
  isAroundSetup,
  isRoundStock,
  defaultTopSetup,
  type FeatureDefinition,
  type FeatureFolder,
  type FeatureInstance,
  type FeatureTreeEntry,
  type LocalConstraint,
  type MachineOrigin,
  type MachiningSetup,
  type NamedDimension,
  type Operation,
  type PersistedImportedMesh,
  type Project,
  type ConstraintSegmentReference,
  type Stock,
  type Tool, cloneTextLayout,
} from '../types/project'
import { cloneTextFeatureData } from '../types/project'
import { isBarStock } from '../types/barStock'
import type { Units } from '../utils/units'
import { convertProjectUnits, convertToolUnits } from '../utils/units'
import { rebuildCannedShapeModels } from '../cannedShapes/model'
import { TURN_CANNED_KIND } from '../cannedShapes/generators/kinds'
import type { CannedShapeData } from '../types/project'
import { uniqueName } from './normalize'
import { decodeProjectFormat } from '../store/helpers/projectFormat'
import { translate } from '../i18n/store'
import type { MachineLoadDiagnostic } from '../machine/diagnostics'
import type { MachineDefinition } from '../engine/gcode/types'
import { findSetupWithTurn, syncProjectSetups } from '../store/helpers/setups'

export interface CamjInspection {
  /** Parsed source project. Always uses source units (not yet converted). */
  project: Project
  /** Ordered folder ids that are importable (at least one feature in the source). */
  folderIds: string[]
  /** Folder id → display name. */
  folderNames: Record<string, string>
  /** Folder id → number of features contained. */
  folderFeatureCount: Record<string, number>
  sourceUnits: Units
  /** True when source stock is derived from a feature (importable). */
  stockIsFeatureBased: boolean
  warnings: string[]
  /**
   * Machine diagnostics from decoding the source (#1119): a retained
   * template-invalid machine, machines the file carried beyond its selected
   * snapshot, duplicate consolidations and re-keyed ids. The import dialog
   * shows these instead of the decode discarding them.
   */
  machineDiagnostics: MachineLoadDiagnostic[]
  /** Custom definitions the source carried, for My Machines if the caller offers them. */
  machineCustomDefinitions: MachineDefinition[]
}

export interface MergeCamjFoldersInput {
  currentProject: Project
  sourceProject: Project
  selectedFolderIds: string[]
  /** When true and source stock is feature-based, replace current stock. */
  importStock?: boolean
}

export interface MergeCamjFoldersResult {
  project: Project
  createdFolderIds: string[]
  createdFeatureIds: string[]
  /** True when the source stock replaced the current stock. */
  stockReplaced: boolean
  warnings: string[]
}

/**
 * Parse a .camj file's text and return the source project plus a folder
 * inspection used to drive the import-selection UI. Throws on JSON parse
 * failure or if the document is missing required arrays.
 */
export function inspectCamjString(text: string): CamjInspection {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('Failed to parse .camj file: invalid JSON.')
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Failed to parse .camj file: not a project object.')
  }

  const candidate = parsed as Partial<Project>
  if (!Array.isArray(candidate.features) || !Array.isArray(candidate.featureFolders)) {
    throw new Error('Failed to parse .camj file: missing features or featureFolders.')
  }
  if (!candidate.meta || typeof candidate.meta !== 'object') {
    throw new Error('Failed to parse .camj file: missing meta.')
  }

  const decoded = decodeProjectFormat(parsed)
  const { project, convertedLegacy, sourceVersion } = decoded
  const sourceUnits: Units = project.meta.units === 'inch' ? 'inch' : 'mm'

  const featureCountByFolder = new Map<string, number>()
  for (const feature of project.features) {
    if (feature.folderId) {
      featureCountByFolder.set(feature.folderId, (featureCountByFolder.get(feature.folderId) ?? 0) + 1)
    }
  }

  const folderIds: string[] = []
  const folderNames: Record<string, string> = {}
  const folderFeatureCount: Record<string, number> = {}
  for (const folder of project.featureFolders) {
    const count = featureCountByFolder.get(folder.id) ?? 0
    if (count === 0) continue
    folderIds.push(folder.id)
    folderNames[folder.id] = folder.name
    folderFeatureCount[folder.id] = count
  }

  const stockIsFeatureBased = Boolean(
    project.stock && project.stock.sourceFeatureId && project.stock.sourceFeature,
  )

  return {
    project,
    folderIds,
    folderNames,
    folderFeatureCount,
    sourceUnits,
    stockIsFeatureBased,
    warnings: [
      ...(convertedLegacy
        ? [`Converted legacy file format ${sourceVersion ?? '1.0'} to 3.0 for import.`]
        : []),
      ...(decoded.modelOutlinesCorrected > 0
        ? [translate('featureTree.properties.model.outlineCorrectedOnImport')]
        : []),
      ...decoded.machineMigration.diagnostics.map((diagnostic) => diagnostic.message),
    ],
    machineDiagnostics: decoded.machineMigration.diagnostics,
    machineCustomDefinitions: decoded.machineMigration.customDefinitions,
  }
}

/**
 * Build a fresh-id generator that avoids collisions with both the existing
 * project state and ids reserved during the same merge call.
 */
function makeIdGenerator(initialUsedIds: Iterable<string>) {
  const used = new Set<string>(initialUsedIds)
  const counters: Record<string, number> = {}
  return function nextId(prefix: string): string {
    counters[prefix] = (counters[prefix] ?? 0) + 1
    let candidate = `${prefix}${String(counters[prefix]).padStart(4, '0')}`
    while (used.has(candidate)) {
      counters[prefix] += 1
      candidate = `${prefix}${String(counters[prefix]).padStart(4, '0')}`
    }
    used.add(candidate)
    return candidate
  }
}

function collectExistingIds(project: Project): Set<string> {
  return new Set([
    ...project.features.map((f) => f.id),
    ...Object.keys(project.featureDefinitions ?? {}),
    ...project.featureFolders.map((f) => f.id),
    ...project.tools.map((t) => t.id),
    ...project.operations.map((o) => o.id),
    ...project.tabs.map((t) => t.id),
    ...project.clamps.map((c) => c.id),
    ...(project.setups ?? []).map((s) => s.id),
    ...Object.keys(project.dimensions ?? {}),
    ...Object.keys(project.modelAssets ?? {}),
  ])
}

function remapConstraint(
  constraint: LocalConstraint,
  featureIdMap: Map<string, string>,
): LocalConstraint | null {
  const remapSegmentReference = (reference: ConstraintSegmentReference): ConstraintSegmentReference | null => {
    if (reference.target.source === 'stock') return reference
    const mapped = featureIdMap.get(reference.target.featureId)
    if (!mapped) return null
    return {
      ...reference,
      target: { source: 'feature', featureId: mapped },
    }
  }

  const segmentIds = constraint.segment_ids.map((id) => featureIdMap.get(id) ?? id)
  const referencedFeatureIds = constraint.segment_ids.filter((id) => featureIdMap.has(id))
  if (referencedFeatureIds.length !== constraint.segment_ids.length) {
    return null
  }

  const next: LocalConstraint = { ...constraint, segment_ids: segmentIds }
  if (constraint.reference_feature_id) {
    const mapped = featureIdMap.get(constraint.reference_feature_id)
    if (!mapped) return null
    next.reference_feature_id = mapped
  }
  if (constraint.reference_intersection) {
    const a = remapSegmentReference(constraint.reference_intersection.a)
    const b = remapSegmentReference(constraint.reference_intersection.b)
    if (!a || !b) return null
    next.reference_intersection = { a, b }
  }
  return next
}

/**
 * A path run's baked `sourceFeatureId` names a row in the *source* project.
 * Imported on its own it would dangle, or — worse — match an unrelated row in
 * the target on an id collision, so point it at the imported copy and clear it
 * when the source was not selected (issue #1112 DE2 review).
 */
function remapImportedTextLayout(
  layout: FeatureInstance['textLayout'],
  featureIdMap: Map<string, string>,
): FeatureInstance['textLayout'] {
  const cloned = cloneTextLayout(layout)
  if (!cloned || cloned.kind !== 'path' || !cloned.sourceFeatureId) return cloned
  const mapped = featureIdMap.get(cloned.sourceFeatureId)
  if (mapped) {
    cloned.sourceFeatureId = mapped
  } else {
    delete cloned.sourceFeatureId
  }
  return cloned
}

/**
 * A Turn's copied profile remembers the feature it was picked from so the
 * dialog can offer Refresh. That id names a row in the *source* project, so it
 * must follow the imported copy for the same reason text-on-a-path does:
 * imported on its own it dangles, and importing both would otherwise disable
 * Refresh as "source missing". The copy itself is baked, so when the source
 * was not selected there is nothing to point at and the stored id is left as
 * it was (still refused as missing).
 */
function remapImportedCannedSource(
  canned: CannedShapeData | null | undefined,
  featureIdMap: Map<string, string>,
): CannedShapeData | null | undefined {
  if (!canned || canned.kind !== TURN_CANNED_KIND) return canned
  const profile = canned.params.profile
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return canned
  const sourceId = (profile as Record<string, unknown>).sourceFeatureId
  if (typeof sourceId !== 'string') return canned
  const mapped = featureIdMap.get(sourceId)
  if (!mapped) return canned
  return {
    ...canned,
    params: {
      ...canned.params,
      profile: { ...(profile as Record<string, unknown>), sourceFeatureId: mapped },
    } as CannedShapeData['params'],
  }
}

/**
 * Merge selected folders from a source .camj project into the current project.
 * Returns a new Project plus the ids that were created. The result is not yet
 * passed through syncFeatureTreeProject — the caller (store action) is
 * expected to run that.
 */
export function mergeCamjFolders(input: MergeCamjFoldersInput): MergeCamjFoldersResult {
  const { currentProject } = input
  const warnings: string[] = []

  const selectedFolderIdSet = new Set(input.selectedFolderIds)
  const wantsStockImport = Boolean(input.importStock)
  if (selectedFolderIdSet.size === 0 && !wantsStockImport) {
    return {
      project: currentProject,
      createdFolderIds: [],
      createdFeatureIds: [],
      stockReplaced: false,
      warnings: ['No folders selected for import.'],
    }
  }

  // 1. Convert source project to target units up front so all numeric values
  //    we copy are already in the right system.
  const sourceProject =
    input.sourceProject.meta.units === currentProject.meta.units
      ? input.sourceProject
      : rebuildCannedShapeModels(convertProjectUnits(input.sourceProject, currentProject.meta.units))

  // 2. Identify features inside selected folders.
  //
  // Around content is imported only onto a bar it can be cut on (issue #395):
  // its features store the unrolled sheet's coordinates and its operations
  // keep the setup they were made for, so an imported Around feature on a bar
  // lying along another axis (or on a block) would have its along-the-bar
  // travel silently turned into rotation. Never re-axis: leave that content
  // out, with a warning, and merge the rest of the source as before.
  //
  // Feature admission and operation admission are separate rules since #1016
  // C2-U1. Hand-drawn Around sheet geometry is round-bar authoring only, so its
  // admission keeps the round requirement. The Around setup's *operations* may
  // also come onto a matching **square** blank, but only the generated-model
  // rotary pair: the target model is an ordinary Top-authored STL whose own
  // coordinates carry across unchanged, so nothing is transposed either.
  const sourceAroundSetup = (sourceProject.setups ?? []).find(isAroundSetup)
  const targetBarAxis = isBarStock(currentProject.stock) ? currentProject.stock.axis : null
  const aroundAxisMatches = sourceAroundSetup !== undefined
    && targetBarAxis !== null
    && targetBarAxis === sourceAroundSetup.orientation.axis
  const aroundFeaturesImportable = aroundAxisMatches && isRoundStock(currentProject.stock)
  const aroundOperationsImportable = aroundAxisMatches
  let aroundLeftOut = 0

  const sourceFolderById = new Map(sourceProject.featureFolders.map((f) => [f.id, f]))
  const importedFeatures: FeatureInstance[] = []
  for (const feature of sourceProject.features) {
    if (feature.folderId && selectedFolderIdSet.has(feature.folderId)) {
      if (feature.authoringFace === 'around' && !aroundFeaturesImportable) {
        aroundLeftOut += 1
        continue
      }
      importedFeatures.push(feature)
    }
  }

  if (importedFeatures.length === 0 && !wantsStockImport) {
    return {
      project: currentProject,
      createdFolderIds: [],
      createdFeatureIds: [],
      stockReplaced: false,
      warnings: ['Selected folders contain no features.'],
    }
  }

  // 3. Set up id generator + remap tables.
  const usedIds = collectExistingIds(currentProject)
  const nextId = makeIdGenerator(usedIds)

  const folderIdMap = new Map<string, string>()
  const featureIdMap = new Map<string, string>()
  const dimensionIdMap = new Map<string, string>()
  const modelAssetIdMap = new Map<string, string>()
  const toolIdMap = new Map<string, string>()

  // Pre-allocate folder ids (preserve folder order from source).
  const orderedSelectedFolderIds = sourceProject.featureFolders
    .map((folder) => folder.id)
    .filter((id) => selectedFolderIdSet.has(id))

  // 4. Resolve unique names + new ids for folders.
  const existingFolderNames = currentProject.featureFolders.map((f) => f.name)
  const newFolders: FeatureFolder[] = []
  const reservedFolderNames: string[] = []
  for (const folderId of orderedSelectedFolderIds) {
    const sourceFolder = sourceFolderById.get(folderId)
    if (!sourceFolder) continue
    const newId = nextId('fd')
    folderIdMap.set(folderId, newId)
    const folderName = uniqueName(sourceFolder.name, [...existingFolderNames, ...reservedFolderNames])
    reservedFolderNames.push(folderName)
    newFolders.push({
      id: newId,
      name: folderName,
      collapsed: sourceFolder.collapsed,
      section: sourceFolder.section,
    })
  }

  // 5. Resolve features.
  // First pass: allocate ids, model assets, dimensions, and unique names.
  const existingFeatureNames = currentProject.features.map((f) => f.name)
  const reservedFeatureNames: string[] = []
  const reservedNewIds: Map<string, string> = new Map() // sourceFeatureId -> newFeatureId
  for (const feature of importedFeatures) {
    const newFeatureId = nextId('f')
    featureIdMap.set(feature.id, newFeatureId)
    reservedNewIds.set(feature.id, newFeatureId)
  }

  // Decide which named dimensions to bring across: dimensions referenced by
  // z_top/z_bottom of any imported feature.
  const referencedDimensionIds = new Set<string>()
  for (const feature of importedFeatures) {
    if (typeof feature.z_top === 'string') referencedDimensionIds.add(feature.z_top)
    if (typeof feature.z_bottom === 'string') referencedDimensionIds.add(feature.z_bottom)
  }
  const newDimensions: Record<string, NamedDimension> = {}
  for (const sourceDimId of referencedDimensionIds) {
    const sourceDim = sourceProject.dimensions?.[sourceDimId]
    if (!sourceDim) continue
    const newDimId = nextId('dim')
    dimensionIdMap.set(sourceDimId, newDimId)
    newDimensions[newDimId] = { ...sourceDim, id: newDimId }
  }

  const definitionIdsToImport = new Set(importedFeatures.map((feature) => feature.definitionId))
  if (wantsStockImport && sourceProject.stock.sourceFeature) {
    definitionIdsToImport.add(sourceProject.stock.sourceFeature.definitionId)
    if (sourceProject.stock.shaped) definitionIdsToImport.add(sourceProject.stock.shaped.side.definitionId)
  }

  // Decide which model assets to bring across from imported definitions.
  const referencedMeshAssetIds = new Set<string>()
  for (const definitionId of definitionIdsToImport) {
    const meshAssetId = sourceProject.featureDefinitions[definitionId]?.stl?.meshAssetId
    if (meshAssetId) referencedMeshAssetIds.add(meshAssetId)
  }
  const newModelAssets: Record<string, PersistedImportedMesh> = {}
  for (const sourceAssetId of referencedMeshAssetIds) {
    const sourceMesh = sourceProject.modelAssets?.[sourceAssetId]
    if (!sourceMesh) continue
    const newAssetId = nextId('mesh')
    modelAssetIdMap.set(sourceAssetId, newAssetId)
    newModelAssets[newAssetId] = sourceMesh
  }

  // 6. Clone only referenced definitions, preserving shared-instance links.
  const definitionIdMap = new Map<string, string>()
  const mergedDefinitions: Record<string, FeatureDefinition> = { ...currentProject.featureDefinitions }
  for (const sourceDefId of definitionIdsToImport) {
    const sourceDef = sourceProject.featureDefinitions[sourceDefId]
    if (!sourceDef) {
      throw new Error(`Imported feature references missing definition ${sourceDefId}.`)
    }
    const newDefId = nextId('f-')
    definitionIdMap.set(sourceDefId, newDefId)
    const meshAssetId = sourceDef.stl?.meshAssetId
    mergedDefinitions[newDefId] = {
      ...sourceDef,
      id: newDefId,
      canned: remapImportedCannedSource(sourceDef.canned, featureIdMap),
      profile: {
        start: { ...sourceDef.profile.start },
        segments: sourceDef.profile.segments.map((segment) => ({ ...segment })),
        closed: sourceDef.profile.closed,
      },
      dimensions: sourceDef.dimensions.map((dimension) => ({ ...dimension })),
      text: cloneTextFeatureData(sourceDef.text),
      stl: sourceDef.stl
        ? {
            ...sourceDef.stl,
            meshAssetId: meshAssetId ? (modelAssetIdMap.get(meshAssetId) ?? meshAssetId) : undefined,
          }
        : null,
    }
  }

  // 6b. Build lightweight instances with remapped IDs and constraints.
  const newFeatures: FeatureInstance[] = []
  for (const feature of importedFeatures) {
    const newId = featureIdMap.get(feature.id)!
    const newDefinitionId = definitionIdMap.get(feature.definitionId)
    if (!newDefinitionId) throw new Error(`Imported feature references missing definition ${feature.definitionId}.`)
    const sourceFolderId = feature.folderId
    const featureName = uniqueName(feature.name, [...existingFeatureNames, ...reservedFeatureNames])
    reservedFeatureNames.push(featureName)
    const constraints: LocalConstraint[] = []
    for (const constraint of feature.constraints) {
      const remapped = remapConstraint(constraint, featureIdMap)
      if (remapped) constraints.push(remapped)
    }
    newFeatures.push({
      ...feature,
      id: newId,
      name: featureName,
      definitionId: newDefinitionId,
      transform: { ...feature.transform },
      textLayout: remapImportedTextLayout(feature.textLayout, featureIdMap),
      constraints,
      folderId: sourceFolderId ? folderIdMap.get(sourceFolderId) ?? null : null,
      z_top: typeof feature.z_top === 'string' ? (dimensionIdMap.get(feature.z_top) ?? feature.z_top) : feature.z_top,
      z_bottom: typeof feature.z_bottom === 'string' ? (dimensionIdMap.get(feature.z_bottom) ?? feature.z_bottom) : feature.z_bottom,
    })
  }

  // 7. Decide which operations to import. Only operations whose target is
  //    'features' AND all target featureIds are inside the imported set.
  const importedFeatureSourceIds = new Set(importedFeatures.map((f) => f.id))
  const importedFeatureById = new Map(importedFeatures.map((f) => [f.id, f]))
  /**
   * The generated-model rotary pair (issue #1016 C2-B/U1): an ordinary
   * Top-authored STL model is the only Around-setup target that carries onto a
   * square blank. Anything else in the source Around setup is hand-drawn sheet
   * work and stays round-bar only.
   */
  const isRotaryModelOperation = (operation: Operation): boolean => (
    (operation.kind === 'rotary_rough' || operation.kind === 'rotary_finish')
    && operation.target.source === 'features'
    && operation.target.featureIds.length > 0
    && operation.target.featureIds.every((id) => {
      const feature = importedFeatureById.get(id)
      const definition = feature === undefined ? undefined : sourceProject.featureDefinitions[feature.definitionId]
      return feature !== undefined
        && definition !== undefined
        && definition.kind === 'stl'
        && definition.operation === 'model'
        && (feature.authoringFace ?? 'top') === 'top'
    })
  )
  const sourceSetupById = new Map((sourceProject.setups ?? []).map((setup) => [setup.id, setup]))
  const operationsToImport: Operation[] = []
  for (const operation of sourceProject.operations) {
    if (operation.target.source !== 'features') continue
    const targetIds = operation.target.featureIds
    if (targetIds.length === 0) continue
    if (!targetIds.every((id) => importedFeatureSourceIds.has(id))) continue
    // The Around setup is left out with its features when the bars disagree,
    // and on a matching square blank everything but the generated-model rotary
    // pair is hand-drawn sheet work that cannot transpose.
    if (sourceAroundSetup !== undefined && operation.setupId === sourceAroundSetup.id
      && (!aroundOperationsImportable || (!aroundFeaturesImportable && !isRotaryModelOperation(operation)))) {
      aroundLeftOut += 1
      continue
    }
    // An operation naming a setup its own project does not define has no
    // known orientation, so there is no face to import it onto.
    if (operation.setupId !== undefined && !sourceSetupById.has(operation.setupId)) {
      warnings.push(`Operation "${operation.name}" was not imported: its setup is missing from the source project.`)
      continue
    }
    operationsToImport.push(withCompatibleOperationTool(sourceProject, operation))
  }

  if (aroundLeftOut > 0 && sourceAroundSetup !== undefined) {
    const axis = sourceAroundSetup.orientation.axis.toUpperCase()
    warnings.push(
      aroundAxisMatches
        ? `Around content was not imported: this project's blank is square, whose Around sheet takes generated rotary models only (a bar lying along ${axis} carries the generated-model pair). `
          + `The rest of the source was imported; mount a round bar along ${axis} to import hand-drawn Around work.`
        : `Around content was not imported: the source's "Around" setup is for a bar lying along ${axis}, `
          + `and this project has no round bar on that axis. The rest of the source was imported; `
          + `move this project's bar onto that axis, or re-author the Around work here.`,
    )
  }

  // 8. Decide which tools to import: any tool referenced by an imported
  //    operation's toolRef.
  const referencedToolIds = new Set<string>()
  for (const op of operationsToImport) {
    if (op.toolRef) referencedToolIds.add(op.toolRef)
  }
  const existingToolNames = currentProject.tools.map((t) => t.name)
  const reservedToolNames: string[] = []
  const newTools: Tool[] = []
  for (const sourceToolId of referencedToolIds) {
    const sourceTool = sourceProject.tools.find((t) => t.id === sourceToolId)
    if (!sourceTool) continue
    const newToolId = nextId('t')
    toolIdMap.set(sourceToolId, newToolId)
    const toolName = uniqueName(sourceTool.name, [...existingToolNames, ...reservedToolNames])
    reservedToolNames.push(toolName)
    const converted = convertToolUnits(sourceTool, currentProject.meta.units)
    newTools.push({ ...converted, id: newToolId, name: toolName })
  }

  // 9. Build new operations with remapped refs.
  //
  // An imported operation keeps the turn it was made for (issue #944). Setup
  // ids are per project, so each source setup maps onto the setup here that
  // is turned the same way; when there is none, a setup with that turn is
  // added. The operation never lands on another face or another flip axis:
  // that would be a move, and a move is an explicit, validated action. An
  // operation from a project saved before setups existed was made for Top,
  // whichever setup this project happens to be on.
  let nextSetups: MachiningSetup[] = currentProject.setups
  const setupIdFor = (operation: Operation): string => {
    const sourceSetup = operation.setupId === undefined ? undefined : sourceSetupById.get(operation.setupId)
    const template = sourceSetup ?? defaultTopSetup()
    // Either bar shape re-axes an imported Around setup (issue #1016 C2-U1).
    // `findSetupWithTurn` below still refuses to borrow an Around turn across
    // axes; the matched-axis cases never transpose geometry.
    const orientation = template.kind === 'around' && isBarStock(currentProject.stock)
      ? { axis: currentProject.stock.axis, angleDeg: 0 } : template.orientation
    // `findSetupWithTurn` matches an Around setup only on the same axis: an
    // Around turn is never borrowed across axes, because the imported
    // features keep their own coordinates (issue #395).
    if ((currentProject.bands || sourceProject.bands) && (
      JSON.stringify(currentProject.bands?.splits) !== JSON.stringify(sourceProject.bands?.splits)
      || currentProject.bands?.datum !== sourceProject.bands?.datum
      || currentProject.stock.thickness !== sourceProject.stock.thickness)) {
      throw new Error('Match the layer boundaries, Z zero and thickness before importing operations.')
    }
    const existing = findSetupWithTurn(nextSetups, orientation, template.kind, template.band)
    if (existing) return existing.id
    if (currentProject.bands) throw new Error('Match the layer flip axes before importing operations.')
    const created: MachiningSetup = {
      id: nextId('su'),
      name: uniqueName(template.name, nextSetups.map((setup) => setup.name)),
      ...(template.kind === 'band' ? { kind: 'band' as const, band: template.band } : {}),
      ...(template.kind === 'around' ? { kind: 'around' as const } : {}),
      orientation: { ...orientation },
      indexing: 'manual',
      registration: [],
      notes: '',
      operationIds: [],
    }
    nextSetups = [...nextSetups, created]
    warnings.push(`Added setup "${created.name}" for the imported operations.`)
    return created.id
  }
  const existingOperationNames = currentProject.operations.map((o) => o.name)
  const reservedOperationNames: string[] = []
  const operationIds = new Map(operationsToImport.map((operation) => [operation.id, nextId('op')]))
  const newOperations: Operation[] = []
  for (const operation of operationsToImport) {
    const newOpId = operationIds.get(operation.id)
    if (newOpId === undefined) continue
    const rootId = operation.chainLink && operationIds.get(operation.chainLink.rootId)
    const prerequisites = operationChainPrefix(sourceProject.operations, operation)
    if (prerequisites === null || prerequisites.some((pass) => !operationIds.has(pass.id))) {
      warnings.push('Operation "' + operation.name + '" was not imported because its chain is incomplete.')
      continue
    }
    const opName = uniqueName(operation.name, [...existingOperationNames, ...reservedOperationNames])
    reservedOperationNames.push(opName)
    const target = operation.target.source === 'features'
      ? {
          source: 'features' as const,
          featureIds: operation.target.featureIds.map((id) => featureIdMap.get(id) ?? id),
        }
      : operation.target
    const toolRef = operation.toolRef ? (toolIdMap.get(operation.toolRef) ?? null) : null
    const plasmaStartPoints = operation.plasmaStartPoints === undefined ? undefined : Object.fromEntries(
      Object.entries(operation.plasmaStartPoints).map(([contourId, point]) => {
        const parentId = operation.target.source === 'features'
          ? operation.target.featureIds.find((id) => contourId.startsWith(`${id}:text:`)) : undefined
        const id = featureIdMap.get(contourId) ?? (parentId
          ? `${featureIdMap.get(parentId) ?? parentId}${contourId.slice(parentId.length)}` : contourId)
        return [id, point]
      }),
    )
    const flatBottom = operation.flatBottomVCarve
    const remapWallId = (id: string) => {
      const parentId = [...featureIdMap.keys()].find((featureId) => id.startsWith(featureId + ':text:') || id.startsWith(featureId + ':canned:'))
      return featureIdMap.get(id) ?? (parentId ? featureIdMap.get(parentId) + id.slice(parentId.length) : id)
    }
    newOperations.push({
      ...operation,
      ...(flatBottom ? {
        flatBottomVCarve: {
          ...flatBottom,
          ...(flatBottom.excludedWallIds ? { excludedWallIds: flatBottom.excludedWallIds.map(remapWallId) } : {}),
          ...(flatBottom.enclosingPocketId ? { enclosingPocketId: featureIdMap.get(flatBottom.enclosingPocketId) ?? flatBottom.enclosingPocketId } : {}),
        },
      } : {}),
      id: newOpId,
      ...(operation.chainLink && rootId ? { chainLink: { ...operation.chainLink, rootId } } : {}),
      name: opName,
      target,
      toolRef,
      setupId: setupIdFor(operation),
      ...(plasmaStartPoints === undefined ? {} : { plasmaStartPoints }),
    })
  }

  // 10. Optionally import stock from source when feature-based. The source
  //     project's MachineOrigin comes across verbatim (so any custom origin
  //     placement is preserved); if the source has no origin we fall back to
  //     defaultOrigin computed from the new stock's bounds.
  let nextStock: Stock = currentProject.stock
  let nextOrigin: MachineOrigin = currentProject.origin
  let stockReplaced = false
  if (wantsStockImport) {
    const srcStock = sourceProject.stock
    if (!srcStock?.sourceFeatureId || !srcStock.sourceFeature) {
      warnings.push('Source stock is not feature-based; stock import skipped.')
    } else {
      const newStockFeatureId = nextId('f')
      const newDefinitionId = definitionIdMap.get(srcStock.sourceFeature.definitionId)
      if (!newDefinitionId) {
        throw new Error(`Imported stock references missing definition ${srcStock.sourceFeature.definitionId}.`)
      }
      const newStockFeature: FeatureInstance = {
        ...srcStock.sourceFeature,
        id: newStockFeatureId,
        definitionId: newDefinitionId,
        transform: { ...srcStock.sourceFeature.transform },
        textLayout: cloneTextLayout(srcStock.sourceFeature.textLayout),
        constraints: srcStock.sourceFeature.constraints.flatMap((constraint) => {
          const remapped = remapConstraint(constraint, featureIdMap)
          return remapped ? [remapped] : []
        }),
      }
      nextStock = {
        profile: srcStock.profile,
        thickness: srcStock.thickness,
        material: srcStock.material,
        color: srcStock.color,
        visible: srcStock.visible,
        origin: srcStock.origin,
        sourceFeatureId: newStockFeatureId,
        sourceFeature: newStockFeature,
        ...(srcStock.shaped && { shaped: { ...srcStock.shaped, side: {
          ...srcStock.shaped.side, id: nextId('f'), definitionId: definitionIdMap.get(srcStock.shaped.side.definitionId)!,
          constraints: srcStock.shaped.side.constraints.flatMap(c => remapConstraint(c, featureIdMap) ?? []),
        } } }),
      }
      nextOrigin = sourceProject.origin ?? defaultOrigin(nextStock)
      stockReplaced = true
    }
  }

  // 11. Compose merged project.
  const newTreeEntries: FeatureTreeEntry[] = newFolders.map((folder) => ({
    type: 'folder' as const,
    folderId: folder.id,
  }))

  const mergedProject: Project = {
    ...currentProject,
    meta: { ...currentProject.meta, modified: new Date().toISOString() },
    stock: nextStock,
    origin: nextOrigin,
    dimensions: { ...currentProject.dimensions, ...newDimensions },
    modelAssets: { ...currentProject.modelAssets, ...newModelAssets },
    featureDefinitions: mergedDefinitions,
    features: [...currentProject.features, ...newFeatures],
    featureFolders: [...currentProject.featureFolders, ...newFolders],
    featureTree: [...currentProject.featureTree, ...newTreeEntries],
    tools: [...currentProject.tools, ...newTools],
    operations: [...currentProject.operations, ...newOperations],
    setups: nextSetups,
  }

  return {
    // Reconciled so each setup lists the operations it just received.
    project: syncProjectSetups(mergedProject),
    createdFolderIds: newFolders.map((f) => f.id),
    createdFeatureIds: newFeatures.map((f) => f.id),
    stockReplaced,
    warnings,
  }
}
