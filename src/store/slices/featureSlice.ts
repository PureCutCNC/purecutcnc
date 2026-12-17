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

import type { StateCreator } from 'zustand'
import type {
  FeatureDefinition,
  FeatureFolder,
  FeatureInstance,
  FeatureTreeEntry,
  Project,
  SketchFeature,
} from '../../types/project'
import { activeFace, aroundSheetAuthoringRefused, featureOperation } from '../helpers/activeFace'
import type { ProjectStore } from '../types'
import { nextUniqueGeneratedId } from '../helpers/ids'
import {
  cloneProject,
  normalizeFeatureZRange,
  projectsEqual,
  syncFeatureTreeProject,
  syncFeatureBasedStock,
} from '../helpers/normalize'
import {
  getStockBounds,
  rectProfile,
  circleProfile,
  ellipseProfile,
  polygonProfile,
  slotProfile,
  splineProfile,
  ngonProfile,
  getProfileBounds,
  IDENTITY_MATRIX,
} from '../../types/project'
import { roundedRectProfile, chamferedRectProfile } from '../helpers/cannedRectProfiles'
import { multiplyMatrix, rotateMatrix, translateMatrix } from '../helpers/instanceTransforms'
import { addCannedShapeFeature } from '../helpers/cannedShapeCreation'
import { CHAMFER_RECT_CANNED_KIND, ELLIPSE_CANNED_KIND, NGON_CANNED_KIND, ROUND_RECT_CANNED_KIND, SLOT_CANNED_KIND } from '../../cannedShapes/generators/kinds'
import { toBlockStock } from '../helpers/stockShape'
import { uniqueName } from '../../import'
import { buildShapeFeature } from '../helpers/buildShapeFeature'
import { createAddGearFeatureAction } from '../helpers/gearFeature'
import { createAddRotaryPatternAction } from '../helpers/rotaryPatterns'
import { createAddRotarySolidAction } from '../helpers/rotarySolids'
import { commonSectionOfIds, isMachinable, isSolid, sectionForOperation } from '../helpers/featureRoles'
import { barSeedsModel } from '../helpers/projectType'
import {
  normalizeDerivedFeatureNameStem,
  insertDerivedFeaturesAfterSources,
  insertDerivedFeatureTreeEntries,
  cutFeaturesByCutterGrouped,
  createDerivedFeature,
  previewOffsetFeatures,
  type DerivedFeatureGroup,
} from '../helpers/derivedFeatures'
import { createDefinitionForFeature, createFeatureInstance, gcOrphanedDefinitions } from '../helpers/featureDefinitions'
import { resolveFeatureInstance, resolveFeatureInstances, resolvedFeatureMap, resolvedProjectFeatures } from '../helpers/resolveFeatures'
import { expandTextFeature } from '../helpers/textExpansion'
import { expandCannedFeature } from '../helpers/cannedExpansion'
import { cannedShapeIsExpandable, isCannedFeature } from '../../cannedShapes'
import { cannedModelZTop, rebuildCannedShapeModelDefinitions } from '../../cannedShapes/model'
import {
  buildSegmentAnnotations,
  clipperContourToProfile,
  clipperContourToProfilePreserving,
} from '../../engine/toolpaths/arcReconstruction'
import { unionClipperPaths, flattenFeatureToClipperPath } from '../helpers/clipping'
import { isImportedModelFeature, normalizeImportedModelStorage, pruneUnusedModelAssets } from '../helpers/modelAssets'
import { resolveFolderAssignments } from '../helpers/operationDefaults'
import type { FeatureOffset } from '../../sketch/constraintSolver'
import { applyFeaturePatch, applyTranslatedFeatureOffsets } from '../helpers/featureMutations'
import type { ReferencedSketchFeature } from '../helpers/copyFeatures'

export type FeatureSlice = Pick<
  ProjectStore,
  | 'addFeature'
  | 'updateFeature'
  | 'updateFeatures'
  | 'deleteFeature'
  | 'deleteFeatures'
  | 'reorderFeatures'
  | 'addFeatureFolder'
  | 'updateFeatureFolder'
  | 'deleteFeatureFolder'
  | 'assignFeaturesToFolder'
  | 'moveFeatureTreeFeature'
  | 'reorderFeatureTreeEntries'
  | 'setAllFeaturesVisible'
  | 'groupSelectedFeaturesIntoNewFolder'
  | 'addRectFeature'
  | 'addCircleFeature'
  | 'addEllipseFeature'
  | 'addPolygonFeature'
  | 'addSplineFeature'
  | 'addSlotFeature'
  | 'addNgonFeature'
  | 'addGearFeature'
  | 'addRotaryPattern'
  | 'addRotarySolid'
  | 'addRoundRectFeature'
  | 'addChamferRectFeature'
  | 'alignFeatures'
  | 'distributeFeatures'
  | 'mergeSelectedFeatures'
  | 'cutSelectedFeatures'
  | 'offsetSelectedFeatures'
  | 'expandTextFeature'
  | 'expandCannedFeature'
>

/**
 * Whether a derived-creation result would author new geometry on a round-only
 * Around sheet (issue #1016 C2-U1F). A derived feature keeps its source's
 * {@link SketchFeature.authoringFace} (`derivedFeatures.ts`), and these paths
 * insert it directly rather than through `addFeature`, so the resulting faces
 * — not the current workspace face — are what the square blank's policy must
 * judge. An unset face means Top, so it is never refused here. A derived region
 * or construction row never cuts the sheet, so it is admitted on a square
 * blank's Around sheet (issue #1112 decision 17).
 *
 * Returns true before any project, selection, history or pending mutation.
 */
function derivedAroundAuthoringRefused(project: Project, features: readonly SketchFeature[]): boolean {
  return features.some((feature) => aroundSheetAuthoringRefused(project, feature.authoringFace ?? 'top', featureOperation(project, feature)))
}

function referencedFeatureDraft(feature: SketchFeature): ReferencedSketchFeature | null {
  const raw = feature as unknown as Record<string, unknown>
  const hasDefinitionId = 'definitionId' in raw
  const hasTransform = 'transform' in raw
  if (!hasDefinitionId && !hasTransform) return null
  const transform = raw.transform as Record<string, unknown> | null
  if (typeof raw.definitionId !== 'string'
    || !transform
    || typeof transform !== 'object'
    || !['a', 'b', 'c', 'd', 'e', 'f'].every((key) => Number.isFinite(transform[key]))) {
    throw new Error(`Feature draft ${feature.id} has an invalid definition reference`)
  }
  return feature as ReferencedSketchFeature
}

interface GeneratedFeatureExpansion {
  folders: FeatureFolder[]
  features: FeatureInstance[]
  definitions: Record<string, FeatureDefinition>
}

/**
 * Insert a generated expansion (Text's glyph rows or a canned shape's outline
 * rows) directly after its source row. Both expansion kinds keep the source row
 * and add one grouped folder each, so the two actions share this state write.
 */
function insertGeneratedExpansion(
  state: ProjectStore,
  sourceFeatureId: string,
  result: GeneratedFeatureExpansion,
): Partial<ProjectStore> {
  const nextFeatureFolders = [...state.project.featureFolders, ...result.folders]
  const nextFeatureDefinitions = {
    ...state.project.featureDefinitions,
    ...result.definitions,
  }

  const sourceTreeIndex = state.project.featureTree.findIndex(
    (entry) => entry.type === 'feature' && entry.featureId === sourceFeatureId,
  )
  const newTreeEntries: FeatureTreeEntry[] = result.folders.map((folder) => ({
    type: 'folder' as const,
    folderId: folder.id,
  }))
  const nextFeatureTree = sourceTreeIndex >= 0
    ? [
        ...state.project.featureTree.slice(0, sourceTreeIndex + 1),
        ...newTreeEntries,
        ...state.project.featureTree.slice(sourceTreeIndex + 1),
      ]
    : [...state.project.featureTree, ...newTreeEntries]

  const nextProject = syncFeatureTreeProject({
    ...state.project,
    featureFolders: nextFeatureFolders,
    featureDefinitions: nextFeatureDefinitions,
    features: [...state.project.features, ...result.features],
    featureTree: nextFeatureTree,
    meta: { ...state.project.meta, modified: new Date().toISOString() },
  })

  return {
    project: nextProject,
    selection: {
      ...state.selection,
      selectedFeatureId: null,
      selectedFeatureIds: [],
      selectedNode: null,
      mode: 'feature',
      activeControl: null,
    },
    history: {
      past: [...state.history.past, cloneProject(state.project)].slice(-100),
      future: [],
      transactionStart: null,
    },
  }
}

export function createFeatureSlice(
  set: Parameters<StateCreator<ProjectStore>>[0],
  get: Parameters<StateCreator<ProjectStore>>[1],
): FeatureSlice {
  return {
    // ── Feature folders ──────────────────────────────────────

    addFeatureFolder: (section = 'features') => {
      const state = get()
      const nextId = nextUniqueGeneratedId(state.project, 'fd')
      const existingSectionFolders = state.project.featureFolders.filter((folder) => (folder.section ?? 'features') === section)
      const folder: FeatureFolder = {
        id: nextId,
        name: `${section === 'regions' ? 'Region folder' : section === 'construction' ? 'Construction folder' : 'Folder'} ${existingSectionFolders.length + 1}`,
        collapsed: false,
        section,
      }

      set((s) => {
        const nextProject = syncFeatureTreeProject({
          ...s.project,
          featureFolders: [...s.project.featureFolders, folder],
          featureTree: [...s.project.featureTree, { type: 'folder', folderId: nextId }],
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        })
        return {
          project: nextProject,
          pendingShapeAction: null,
          selection: {
            ...s.selection,
            selectedFeatureId: null,
            selectedFeatureIds: [],
            selectedNode: { type: 'folder', folderId: nextId },
            mode: 'feature',
            activeControl: null,
          },
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      })

      return nextId
    },

    updateFeatureFolder: (id, patch) =>
      set((s) => {
        const nextProject = {
          ...s.project,
          featureFolders: s.project.featureFolders.map((folder) => (
            folder.id === id ? { ...folder, ...patch } : folder
          )),
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    deleteFeatureFolder: (id) =>
      set((s) => {
        const folderFeatures = s.project.features.filter((feature) => feature.folderId === id)
        const nextFeatureTree = s.project.featureTree.flatMap((entry) => (
          entry.type === 'folder' && entry.folderId === id
            ? folderFeatures.map((feature) => ({ type: 'feature', featureId: feature.id } as FeatureTreeEntry))
            : [entry]
        ))
        const nextProject = syncFeatureTreeProject({
          ...s.project,
          featureFolders: s.project.featureFolders.filter((folder) => folder.id !== id),
          featureTree: nextFeatureTree,
          features: s.project.features.map((feature) => (
            feature.folderId === id ? { ...feature, folderId: null } : feature
          )),
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        })
        return {
          project: nextProject,
          selection: {
            ...s.selection,
            selectedNode: s.selection.selectedNode?.type === 'folder' && s.selection.selectedNode.folderId === id
              ? { type: 'features_root' }
              : s.selection.selectedNode,
            selectedFeatureId: s.selection.selectedFeatureId,
            selectedFeatureIds: s.selection.selectedFeatureIds,
            mode: 'feature',
            activeControl: null,
          },
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    assignFeaturesToFolder: (featureIds, folderId) =>
      set((s) => {
        const ids = featureIds.filter((id, index) => featureIds.indexOf(id) === index)
        if (ids.length === 0) {
          return {}
        }
        // P2-1: skip features that are in a grouped folder and would be moved to a different folder.
        // Reorder within the same folder (folderId === feature.folderId) stays allowed. Root features
        // (folderId === null) are never in a grouped folder so they always pass.
        const movableIds = ids.filter((id) => {
          const feature = s.project.features.find((f) => f.id === id)
          if (!feature) return false
          if (feature.folderId === null || feature.folderId === folderId) return true
          const currentFolder = s.project.featureFolders.find((f) => f.id === feature.folderId)
          return !currentFolder?.grouped
        })
        if (movableIds.length === 0) {
          return {}
        }
        // A feature may only live in a folder of its own tree section — a
        // section-mismatched assignment falls back to that section's root.
        const resolvedFolderIds = resolveFolderAssignments(s.project, movableIds, folderId)
        const rootAssignedIds = movableIds.filter((id) => (resolvedFolderIds.get(id) ?? null) === null)
        const nextProject = syncFeatureTreeProject({
          ...s.project,
          features: s.project.features.map((feature) => (
            movableIds.includes(feature.id) ? { ...feature, folderId: resolvedFolderIds.get(feature.id) ?? null } : feature
          )),
          featureTree: [
            ...s.project.featureTree.filter((entry) => !(entry.type === 'feature' && movableIds.includes(entry.featureId))),
            ...rootAssignedIds.map((featureId) => ({ type: 'feature', featureId } as FeatureTreeEntry)),
          ],
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        })
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    moveFeatureTreeFeature: (featureId, folderId, beforeFeatureId = null) =>
      set((s) => {
        const sourceFeature = s.project.features.find((feature) => feature.id === featureId)
        if (!sourceFeature) {
          return {}
        }
        if (folderId !== null && !s.project.featureFolders.some((folder) => folder.id === folderId)) {
          return {}
        }
        // Features can only live in folders of their own tree section
        // (features / regions / construction) — reject cross-section moves.
        if (folderId !== null) {
          const targetFolder = s.project.featureFolders.find((folder) => folder.id === folderId)
          const resolvedSource = resolveFeatureInstance(s.project, sourceFeature.id)
          if (!resolvedSource || (targetFolder?.section ?? 'features') !== sectionForOperation(resolvedSource.operation)) {
            return {}
          }
        }

        // P2-1: features in a grouped folder cannot be moved to a different folder or root.
        // Reordering within the same grouped folder (folderId === sourceFeature.folderId) stays allowed.
        const currentFolder = sourceFeature.folderId
          ? s.project.featureFolders.find((f) => f.id === sourceFeature.folderId)
          : null
        if (currentFolder?.grouped && folderId !== sourceFeature.folderId) {
          return {}
        }

        const remainingFeatures = s.project.features.filter((feature) => feature.id !== featureId)
        const nextSourceFeature = { ...sourceFeature, folderId }
        let insertIndex = remainingFeatures.length

        if (beforeFeatureId) {
          const beforeIndex = remainingFeatures.findIndex((feature) => feature.id === beforeFeatureId)
          const beforeFeature = remainingFeatures.find((feature) => feature.id === beforeFeatureId)
          if (beforeIndex !== -1 && beforeFeature && beforeFeature.folderId === folderId) {
            insertIndex = beforeIndex
          }
        } else if (folderId !== null) {
          const folderIndexes = remainingFeatures
            .map((feature, index) => (feature.folderId === folderId ? index : -1))
            .filter((index) => index !== -1)
          if (folderIndexes.length > 0) {
            insertIndex = folderIndexes[folderIndexes.length - 1] + 1
          }
        }

        const nextFeatures = [...remainingFeatures]
        nextFeatures.splice(insertIndex, 0, nextSourceFeature)

        const rootEntries = s.project.featureTree.filter((entry) => (
          entry.type === 'folder' ||
          (entry.type === 'feature' && entry.featureId !== featureId)
        ))

        let nextFeatureTree = rootEntries
        if (folderId === null) {
          const nextEntry: FeatureTreeEntry = { type: 'feature', featureId }
          if (beforeFeatureId) {
            const targetRootIndex = rootEntries.findIndex((entry) => entry.type === 'feature' && entry.featureId === beforeFeatureId)
            if (targetRootIndex !== -1) {
              nextFeatureTree = [...rootEntries]
              nextFeatureTree.splice(targetRootIndex, 0, nextEntry)
            } else {
              nextFeatureTree = [...rootEntries, nextEntry]
            }
          } else {
            nextFeatureTree = [...rootEntries, nextEntry]
          }
        }

        const nextProject = syncFeatureTreeProject({
          ...s.project,
          features: nextFeatures,
          featureTree: nextFeatureTree,
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        })

        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    reorderFeatureTreeEntries: (entries) =>
      set((s) => {
        const nextProject = syncFeatureTreeProject({
          ...s.project,
          featureTree: entries,
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        })
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    groupSelectedFeaturesIntoNewFolder: () => {
      const state = get()
      const selectedIds = state.selection.selectedFeatureIds
      if (selectedIds.length < 2) {
        return ''
      }
      // Groups are single-section: machining features, regions, and
      // construction geometry each only group with their own kind (issue
      // #199). A mixed-section selection is a no-op.
      const section = commonSectionOfIds(state.project, selectedIds)
      if (section === null) {
        return ''
      }
      const nextId = nextUniqueGeneratedId(state.project, 'fd')
      const existingSectionFolders = state.project.featureFolders.filter(
        (folder) => (folder.section ?? 'features') === section,
      )
      const folder: FeatureFolder = {
        id: nextId,
        name: `Group ${existingSectionFolders.length + 1}`,
        collapsed: false,
        section,
        grouped: true,
      }

      set((s) => {
        const idSet = new Set(selectedIds)
        const nextProject = syncFeatureTreeProject({
          ...s.project,
          featureFolders: [...s.project.featureFolders, folder],
          features: s.project.features.map((feature) => (
            idSet.has(feature.id) ? { ...feature, folderId: nextId } : feature
          )),
          featureTree: [
            ...s.project.featureTree.filter((entry) => !(entry.type === 'feature' && idSet.has(entry.featureId))),
            { type: 'folder' as const, folderId: nextId },
          ],
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        })
        return {
          project: nextProject,
          pendingShapeAction: null,
          selection: {
            ...s.selection,
            selectedFeatureId: selectedIds[selectedIds.length - 1],
            selectedFeatureIds: [...selectedIds],
            selectedNode: { type: 'folder', folderId: nextId },
            mode: 'feature',
            activeControl: null,
            groupFolderId: nextId,
          },
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      })

      return nextId
    },

    setAllFeaturesVisible: (visible) =>
      set((s) => {
        const resolved = resolvedFeatureMap(s.project)
        const nextProject = {
          ...s.project,
          features: s.project.features.map((feature) => (
            resolved.get(feature.id) && isMachinable(resolved.get(feature.id)!)
              ? { ...feature, visible }
              : feature
          )),
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    // ── Feature CRUD ─────────────────────────────────────────

    addFeature: (feature) =>
      set((s) => {
        const { _clonedDefinition: clonedDefinition, ...featureForInsert } =
          feature as SketchFeature & { _clonedDefinition?: FeatureDefinition }
        const safeId = s.project.features.some((existing) => existing.id === featureForInsert.id)
          ? nextUniqueGeneratedId(s.project, 'f')
          : featureForInsert.id
        // A new feature belongs to the face the workspace is on (issue #945);
        // one that names its face — a copy of derived geometry — keeps it. The
        // face is known before the base-solid rule runs: an Around feature is
        // never the base solid, so it must not be forced to Add (#395).
        const authoringFace = featureForInsert.authoringFace ?? activeFace(s.project)
        // The Around face is workflow-available on a real square blank, but its
        // unrolled sheet is round-only (issue #1016 C2-U1): a feature that would
        // be authored there is refused before any id, asset, tree, history or
        // selection work. A generated solid (C2-B) lands as an ordinary Top
        // model through its own action and never comes through here. A region or
        // a construction row is not a cut, so the sheet takes it (issue #1112
        // decision 17).
        if (aroundSheetAuthoringRefused(s.project, authoringFace, featureOperation(s.project, featureForInsert))) return {}
        // A rotary project's bar is already the material (#1054), so a first
        // subtract is a cut into the bar, not a base solid waiting to be made
        // into Add. Block projects keep the base-add rule unchanged.
        const needsBaseAdd = !barSeedsModel(s.project)
        const isFirstSolidFeature = needsBaseAdd && isSolid({ ...featureForInsert, authoringFace })
          && !resolvedProjectFeatures(s.project).some(isSolid)
        const preserveImportedModelOperation = isFirstSolidFeature && isImportedModelFeature(featureForInsert)
        const selectedNode = s.selection.selectedNode
        let effectiveFolderId: string | null = featureForInsert.folderId ?? null
        let insertAfterFeatureId: string | null = null
        if (selectedNode?.type === 'folder') {
          effectiveFolderId = selectedNode.folderId
        } else if (selectedNode?.type === 'feature') {
          const selectedFeature = s.project.features.find((f) => f.id === selectedNode.featureId)
          effectiveFolderId = selectedFeature?.folderId ?? null
          insertAfterFeatureId = selectedNode.featureId
        }
        const effectiveFolder = effectiveFolderId
          ? s.project.featureFolders.find((folder) => folder.id === effectiveFolderId) ?? null
          : null
        const effectiveFolderSection = effectiveFolder?.section ?? 'features'
        if (effectiveFolderSection !== sectionForOperation(featureForInsert.operation)) {
          effectiveFolderId = null
        }
        if ((activeFace(s.project) === 'around' || authoringFace === 'around')
          && (featureForInsert.kind === 'stl' || featureForInsert.operation === 'model')) return {}
        const safeFeatureBase: SketchFeature = isFirstSolidFeature && !preserveImportedModelOperation
          ? normalizeFeatureZRange({ ...featureForInsert, id: safeId, folderId: effectiveFolderId, authoringFace, operation: 'add' })
          : normalizeFeatureZRange({ ...featureForInsert, id: safeId, folderId: effectiveFolderId, authoringFace })
        let nextModelAssets = { ...s.project.modelAssets }
        const safeFeature: SketchFeature = {
          ...safeFeatureBase,
          stl: normalizeImportedModelStorage(safeFeatureBase.id, safeFeatureBase.stl, nextModelAssets),
        }

        // Mint a FeatureDefinition for features that don't already have one
        // (idempotent — snapshot results and migrated features already carry
        // an explicit definitionId and are left untouched).
        const referenceFields = referencedFeatureDraft(featureForInsert)
        const featureHasExplicitDefId = referenceFields !== null
        let nextDefinitions = { ...s.project.featureDefinitions }
        let definitionId: string

        if (!featureHasExplicitDefId) {
          const minted = createDefinitionForFeature(s.project, safeFeature)
          definitionId = minted.definitionId
          nextDefinitions = { ...nextDefinitions, [minted.definitionId]: minted.definition }
        } else {
          definitionId = referenceFields.definitionId
          if (clonedDefinition) {
            nextDefinitions = { ...nextDefinitions, [clonedDefinition.id]: clonedDefinition }
          }
        }
        // A canned model is a definition until its mesh exists, so the same
        // write that mints/uses the definition builds the mesh imported-model
        // consumers read (#1112 A2). A sketch kind is a no-op.
        const rebuiltCannedModel = rebuildCannedShapeModelDefinitions(
          { ...s.project, modelAssets: nextModelAssets, featureDefinitions: nextDefinitions },
          new Set([definitionId]),
        )
        nextDefinitions = rebuiltCannedModel.featureDefinitions
        nextModelAssets = rebuiltCannedModel.modelAssets
        // A new model's height comes from its regenerated mesh, not from the
        // draft's placeholder span, so the first consumer already sees it.
        const rebuiltModel = rebuiltCannedModel.models.get(definitionId)
        const instanceDraft = rebuiltModel
          ? { ...safeFeature, z_top: cannedModelZTop(s.project, safeFeature.z_bottom, rebuiltModel) }
          : safeFeature

        const safeInstance = createFeatureInstance(
          instanceDraft,
          definitionId,
          referenceFields?.transform ?? IDENTITY_MATRIX,
        )

        let nextFeatures: FeatureInstance[]
        let nextTree: FeatureTreeEntry[]
        if (insertAfterFeatureId !== null) {
          const idx = s.project.features.findIndex((f) => f.id === insertAfterFeatureId)
          nextFeatures = idx >= 0
            ? [...s.project.features.slice(0, idx + 1), safeInstance, ...s.project.features.slice(idx + 1)]
            : [...s.project.features, safeInstance]
          if (effectiveFolderId === null) {
            const treeIdx = s.project.featureTree.findIndex(
              (e) => e.type === 'feature' && e.featureId === insertAfterFeatureId
            )
            nextTree = treeIdx >= 0
              ? [...s.project.featureTree.slice(0, treeIdx + 1), { type: 'feature', featureId: safeInstance.id }, ...s.project.featureTree.slice(treeIdx + 1)]
              : [...s.project.featureTree, { type: 'feature', featureId: safeInstance.id }]
          } else {
            nextTree = [...s.project.featureTree, { type: 'feature', featureId: safeInstance.id }]
          }
        } else {
          nextFeatures = [...s.project.features, safeInstance]
          nextTree = [...s.project.featureTree, { type: 'feature', featureId: safeInstance.id }]
        }
        const nextProject = syncFeatureTreeProject({
          ...s.project,
          modelAssets: nextModelAssets,
          features: nextFeatures,
          featureTree: nextTree,
          featureDefinitions: nextDefinitions,
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        })
        const result = {
          project: nextProject,
          selection: {
            ...s.selection,
            selectedFeatureId: safeInstance.id,
            selectedFeatureIds: [safeInstance.id],
            selectedNode: { type: 'feature' as const, featureId: safeInstance.id },
            mode: 'feature' as const,
            activeControl: null,
          },
        }

        if (s.history.transactionStart) {
          return result
        }

        return {
          ...result,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    updateFeature: (id, patch) =>
      set((s) => {
        if (!s.project.features.some((feature) => feature.id === id)) {
          return {}
        }
        const updated = applyFeaturePatch(s.project, new Set([id]), patch)
        let nextProject: Project = {
          ...s.project,
          features: updated.features,
          featureDefinitions: updated.featureDefinitions,
          modelAssets: updated.modelAssets,
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }
        nextProject = syncFeatureTreeProject(nextProject)
        nextProject = syncFeatureBasedStock(nextProject)
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        if (s.history.transactionStart) {
          return { project: nextProject }
        }
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    updateFeatures: (ids, patch) =>
      set((s) => {
        if (ids.length === 0) {
          return {}
        }

        const updated = applyFeaturePatch(s.project, new Set(ids), patch)
        let nextProject: Project = {
          ...s.project,
          features: updated.features,
          featureDefinitions: updated.featureDefinitions,
          modelAssets: updated.modelAssets,
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }
        nextProject = syncFeatureTreeProject(nextProject)
        nextProject = syncFeatureBasedStock(nextProject)
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        if (s.history.transactionStart) {
          return { project: nextProject }
        }
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    deleteFeature: (id) =>
      get().deleteFeatures([id]),

    deleteFeatures: (ids) =>
      set((s) => {
        const idsToDelete = new Set(ids)
        const featuresWithInvalidatedConstraints = s.project.features
          .filter((feature) => !idsToDelete.has(feature.id))
          .map((feature) => {
            const updatedConstraints = feature.constraints.map((c) => {
              if (c.type !== 'fixed_distance') return c
              const refId = c.reference_feature_id ?? c.segment_ids[0]
              if (refId && idsToDelete.has(refId)) {
                return { ...c, is_invalid: true, error_message: 'Reference feature was deleted' }
              }
              return c
            })
            if (updatedConstraints.some((c, i) => c !== feature.constraints[i])) {
              return { ...feature, constraints: updatedConstraints }
            }
            return feature
          })

        let stock = s.project.stock
        if (stock.sourceFeatureId && idsToDelete.has(stock.sourceFeatureId)) {
          const stockBounds = getStockBounds(stock)
          const width = Math.max(stockBounds.maxX - stockBounds.minX, 1)
          const height = Math.max(stockBounds.maxY - stockBounds.minY, 1)
          stock = {
            ...toBlockStock(stock),
            profile: rectProfile(stockBounds.minX, stockBounds.minY, width, height),
            sourceFeatureId: null as string | null | undefined,
            sourceFeature: null,
          }
        }

        const nextProject = pruneUnusedModelAssets(syncFeatureTreeProject({
          ...s.project,
          stock,
          features: featuresWithInvalidatedConstraints,
          featureDefinitions: gcOrphanedDefinitions(
            featuresWithInvalidatedConstraints,
            s.project.featureDefinitions,
            stock.sourceFeature, stock.shaped?.side,
          ).definitions,
          featureTree: s.project.featureTree.filter((entry) => !(entry.type === 'feature' && idsToDelete.has(entry.featureId))),
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }))
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        const remainingSelectedIds = s.selection.selectedFeatureIds.filter((featureId) => !idsToDelete.has(featureId))
        const nextPrimaryId =
          s.selection.selectedFeatureId && !idsToDelete.has(s.selection.selectedFeatureId)
            ? s.selection.selectedFeatureId
            : remainingSelectedIds.at(-1) ?? null
        return {
          project: nextProject,
          selection: {
            ...s.selection,
            selectedFeatureId: nextPrimaryId,
            selectedFeatureIds: remainingSelectedIds,
            selectedNode: nextPrimaryId ? { type: 'feature', featureId: nextPrimaryId } : null,
            mode: nextPrimaryId && remainingSelectedIds.length === 1 ? s.selection.mode : 'feature',
            activeControl: nextPrimaryId && remainingSelectedIds.length === 1 ? s.selection.activeControl : null,
          },
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    // ── Boolean / derived ────────────────────────────────────

    mergeSelectedFeatures: (keepOriginals = false) => {
      const state = get()
      const allSelected = resolveFeatureInstances(state.project, state.selection.selectedFeatureIds)
      // A union would freeze generated outlines into a plain shape and lose the
      // parameters. Expand to features first (issue #1112).
      if (allSelected.some(isCannedFeature)) {
        return []
      }
      const selectedFeatures = allSelected
        .filter((feature) => feature.sketch.profile.closed)

      if (selectedFeatures.length < 2) {
        return []
      }

      const anchorFeature = selectedFeatures[0]
      const baseFeature = anchorFeature
      const joinNameStem = normalizeDerivedFeatureNameStem(baseFeature.name)
      const segAnnotations = buildSegmentAnnotations(selectedFeatures)
      const unionPaths = unionClipperPaths(selectedFeatures.map((feature) => flattenFeatureToClipperPath(feature)))
      const createdResults = unionPaths
        .map((path, index) => {
          const profile = clipperContourToProfilePreserving(path, selectedFeatures, segAnnotations)
            ?? clipperContourToProfile(path)
          if (!profile) {
            return null
          }
          return createDerivedFeature(
            state.project,
            baseFeature,
            profile,
            baseFeature.operation,
            uniqueName(index === 0 ? `${joinNameStem} Join` : `${joinNameStem} Join ${index + 1}`, [
              ...state.project.features.map((feature) => feature.name),
            ]),
          )
        })
        .filter((result): result is NonNullable<typeof result> => result !== null)
      const createdFeatures = createdResults.map((result) => result.feature)
      // A join preserves the anchor's authoring face, so a union of Around
      // features would land as new Around rows even though the workspace may
      // have moved Top (issue #1016 C2-U1F). Refuse before any state write.
      if (derivedAroundAuthoringRefused(state.project, createdFeatures)) {
        return []
      }
      const newDefinitions = createdResults.map((result) => result.definition)
      const createdInstances = createdResults.map((result) =>
        createFeatureInstance(result.feature, result.definition.id),
      )

      if (createdFeatures.length === 0) {
        return []
      }

      set((s) => {
        const idsToReplace = new Set(keepOriginals ? [] : selectedFeatures.map((feature) => feature.id))
        const createdGroups: Array<DerivedFeatureGroup<FeatureInstance>> = [
          { sourceId: anchorFeature.id, features: createdInstances },
        ]
        const nextFeatures = insertDerivedFeaturesAfterSources(s.project.features, createdGroups, idsToReplace)
        const nextFeatureTree = insertDerivedFeatureTreeEntries(s.project.featureTree, s.project.features, createdGroups, idsToReplace)
        const nextDefinitions = { ...s.project.featureDefinitions }
        for (const definition of newDefinitions) {
          nextDefinitions[definition.id] = definition
        }
        const finalDefinitions = keepOriginals
          ? nextDefinitions
          : gcOrphanedDefinitions(nextFeatures, nextDefinitions, s.project.stock.sourceFeature, s.project.stock.shaped?.side).definitions
        const nextProject = syncFeatureTreeProject({
          ...s.project,
          features: nextFeatures,
          featureTree: nextFeatureTree,
          featureDefinitions: finalDefinitions,
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        })
        const createdIds = createdFeatures.map((feature) => feature.id)
        const primaryId = createdIds.at(-1) ?? null
        return {
          project: nextProject,
          selection: {
            ...s.selection,
            selectedFeatureId: primaryId,
            selectedFeatureIds: createdIds,
            selectedNode: primaryId ? { type: 'feature', featureId: primaryId } : null,
            mode: 'feature',
            activeControl: null,
          },
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      })

      return createdFeatures.map((feature) => feature.id)
    },

    cutSelectedFeatures: (keepOriginals = false) => {
      const state = get()
      const selectedFeatures = resolveFeatureInstances(state.project, state.selection.selectedFeatureIds)

      // Cutting a canned shape would replace its generated outlines with a
      // frozen boolean result. Expand to features first (issue #1112).
      if (selectedFeatures.some(isCannedFeature)) {
        return []
      }

      if (selectedFeatures.length < 2) {
        return []
      }

      const cutter = selectedFeatures[selectedFeatures.length - 1]
      const targets = selectedFeatures.filter((feature) => {
        if (feature.id === cutter.id) return false
        if (feature.sketch.profile.closed) return true
        return cutter.sketch.profile.closed
      })
      const cutResult = cutFeaturesByCutterGrouped(state.project, [cutter], targets, createDerivedFeature)
      const createdGroups = cutResult.groups
      const createdFeatures = createdGroups.flatMap((group) => group.features)
      // A cut preserves each target's authoring face; direct insertion would
      // bypass `addFeature` (issue #1016 C2-U1F).
      if (derivedAroundAuthoringRefused(state.project, createdFeatures)) {
        return []
      }
      let definitionIndex = 0
      const createdInstanceGroups: Array<DerivedFeatureGroup<FeatureInstance>> = createdGroups.map((group) => ({
        sourceId: group.sourceId,
        features: group.features.map((feature) => {
          const definition = cutResult.definitions[definitionIndex]
          definitionIndex += 1
          if (!definition) {
            throw new Error(`Missing derived definition for feature ${feature.id}`)
          }
          return createFeatureInstance(feature, definition.id)
        }),
      }))

      if (createdFeatures.length === 0) {
        return []
      }

      set((s) => {
        const idsToReplace = new Set(keepOriginals ? [] : targets.map((feature) => feature.id))
        const nextFeatures = insertDerivedFeaturesAfterSources(s.project.features, createdInstanceGroups, idsToReplace)
        const nextFeatureTree = insertDerivedFeatureTreeEntries(s.project.featureTree, s.project.features, createdInstanceGroups, idsToReplace)
        const nextDefinitions = { ...s.project.featureDefinitions }
        for (const definition of cutResult.definitions) {
          nextDefinitions[definition.id] = definition
        }
        const finalDefinitions = keepOriginals
          ? nextDefinitions
          : gcOrphanedDefinitions(nextFeatures, nextDefinitions, s.project.stock.sourceFeature, s.project.stock.shaped?.side).definitions
        const nextProject = syncFeatureTreeProject({
          ...s.project,
          features: nextFeatures,
          featureTree: nextFeatureTree,
          featureDefinitions: finalDefinitions,
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        })
        const createdIds = createdFeatures.map((feature) => feature.id)
        const primaryId = createdIds.at(-1) ?? null
        return {
          project: nextProject,
          selection: {
            ...s.selection,
            selectedFeatureId: primaryId,
            selectedFeatureIds: createdIds,
            selectedNode: primaryId ? { type: 'feature', featureId: primaryId } : null,
            mode: 'feature',
            activeControl: null,
          },
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      })

      return createdFeatures.map((feature) => feature.id)
    },

    offsetSelectedFeatures: (distance) => {
      const state = get()
      // An offset would freeze generated outlines into a plain shape.
      // Expand to features first (issue #1112).
      if (resolveFeatureInstances(state.project, state.selection.selectedFeatureIds).some(isCannedFeature)) {
        return []
      }
      const offsetResult = previewOffsetFeatures(state.project, state.selection.selectedFeatureIds, distance)
      const createdFeatures = offsetResult.features
      // An offset preserves its base feature's authoring face and is inserted
      // directly, bypassing `addFeature` (issue #1016 C2-U1F).
      if (derivedAroundAuthoringRefused(state.project, createdFeatures)) {
        return []
      }
      const createdInstances = createdFeatures.map((feature, index) => {
        const definition = offsetResult.definitions[index]
        if (!definition) {
          throw new Error(`Missing offset definition for feature ${feature.id}`)
        }
        return createFeatureInstance(feature, definition.id)
      })

      if (createdFeatures.length === 0) {
        return []
      }

      set((s) => {
        const nextDefinitions = { ...s.project.featureDefinitions }
        for (const definition of offsetResult.definitions) {
          nextDefinitions[definition.id] = definition
        }
        const nextProject = syncFeatureTreeProject({
          ...s.project,
          features: [...s.project.features, ...createdInstances],
          featureDefinitions: nextDefinitions,
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        })
        const createdIds = createdFeatures.map((feature) => feature.id)
        const primaryId = createdIds.at(-1) ?? null
        return {
          project: nextProject,
          selection: {
            ...s.selection,
            selectedFeatureId: primaryId,
            selectedFeatureIds: createdIds,
            selectedNode: primaryId ? { type: 'feature', featureId: primaryId } : null,
            mode: 'feature',
            activeControl: null,
          },
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      })

      return createdFeatures.map((feature) => feature.id)
    },

    // ── Reorder ──────────────────────────────────────────────

    reorderFeatures: (ids) =>
      set((s) => {
        const map = new Map(s.project.features.map((f) => [f.id, f]))
        const reordered = ids.map((id) => map.get(id)!).filter(Boolean)
        const reorderedProject = { ...s.project, features: reordered }
        const firstSolid = resolvedProjectFeatures(reorderedProject).find(isSolid)
        const normalized = firstSolid && !barSeedsModel(s.project)
          && firstSolid.operation !== 'add' && !isImportedModelFeature(firstSolid)
          ? applyFeaturePatch(reorderedProject, new Set([firstSolid.id]), { operation: 'add' })
          : { features: reordered, featureDefinitions: s.project.featureDefinitions }
        return {
          project: syncFeatureTreeProject({
            ...s.project,
            features: normalized.features,
            featureDefinitions: normalized.featureDefinitions,
            meta: { ...s.project.meta, modified: new Date().toISOString() },
          }),
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    // ── Arrange ──────────────────────────────────────────────

    alignFeatures: (ids, alignment) =>
      set((s) => {
        const idSet = new Set(ids)
        const movedOffsets = new Map<string, FeatureOffset>()
        const eligibleFeatures = resolvedProjectFeatures(s.project)
          .filter((feature) => idSet.has(feature.id) && !feature.locked)
        if (eligibleFeatures.length < 2) {
          return {}
        }

        const featureBounds = new Map(
          eligibleFeatures.map((feature) => [feature.id, getProfileBounds(feature.sketch.profile)] as const),
        )

        let refMinX = Infinity
        let refMaxX = -Infinity
        let refMinY = Infinity
        let refMaxY = -Infinity
        for (const bounds of featureBounds.values()) {
          if (bounds.minX < refMinX) refMinX = bounds.minX
          if (bounds.maxX > refMaxX) refMaxX = bounds.maxX
          if (bounds.minY < refMinY) refMinY = bounds.minY
          if (bounds.maxY > refMaxY) refMaxY = bounds.maxY
        }
        const refCenterX = (refMinX + refMaxX) / 2
        const refCenterY = (refMinY + refMaxY) / 2

        for (const [featureId, bounds] of featureBounds) {
          let dx = 0
          let dy = 0
          switch (alignment) {
            case 'left':
              dx = refMinX - bounds.minX
              break
            case 'right':
              dx = refMaxX - bounds.maxX
              break
            case 'center_horizontal':
              dx = refCenterX - (bounds.minX + bounds.maxX) / 2
              break
            case 'top':
              dy = refMinY - bounds.minY
              break
            case 'bottom':
              dy = refMaxY - bounds.maxY
              break
            case 'center_vertical':
              dy = refCenterY - (bounds.minY + bounds.maxY) / 2
              break
          }
          if (dx !== 0 || dy !== 0) {
            movedOffsets.set(featureId, { dx, dy })
          }
        }

        const nextFeatures = applyTranslatedFeatureOffsets(s.project, movedOffsets)
        const nextProject = {
          ...s.project,
          features: nextFeatures,
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    distributeFeatures: (ids, distribution) =>
      set((s) => {
        const idSet = new Set(ids)
        const movedOffsetsDist = new Map<string, FeatureOffset>()
        const eligibleFeatures = resolvedProjectFeatures(s.project)
          .filter((feature) => idSet.has(feature.id) && !feature.locked)
        if (eligibleFeatures.length < 3) {
          return {}
        }

        const axis: 'x' | 'y' =
          distribution === 'horizontal_gaps' || distribution === 'horizontal_centers' ? 'x' : 'y'
        const mode: 'gaps' | 'centers' =
          distribution === 'horizontal_gaps' || distribution === 'vertical_gaps' ? 'gaps' : 'centers'

        const entries = eligibleFeatures.map((feature) => {
          const bounds = getProfileBounds(feature.sketch.profile)
          const min = axis === 'x' ? bounds.minX : bounds.minY
          const max = axis === 'x' ? bounds.maxX : bounds.maxY
          return { feature, bounds, min, max, center: (min + max) / 2, size: max - min }
        })

        entries.sort((a, b) => (mode === 'centers' ? a.center - b.center : a.min - b.min))

        const offsets = new Map<string, number>()
        if (mode === 'centers') {
          const firstCenter = entries[0].center
          const lastCenter = entries[entries.length - 1].center
          const step = (lastCenter - firstCenter) / (entries.length - 1)
          entries.forEach((entry, index) => {
            if (index === 0 || index === entries.length - 1) {
              return
            }
            const targetCenter = firstCenter + step * index
            const delta = targetCenter - entry.center
            if (delta !== 0) {
              offsets.set(entry.feature.id, delta)
            }
          })
        } else {
          const spanStart = entries[0].min
          const spanEnd = entries[entries.length - 1].max
          const totalSize = entries.reduce((sum, entry) => sum + entry.size, 0)
          const gap = (spanEnd - spanStart - totalSize) / (entries.length - 1)
          let cursor = entries[0].max
          for (let index = 1; index < entries.length - 1; index++) {
            const entry = entries[index]
            const targetMin = cursor + gap
            const delta = targetMin - entry.min
            if (delta !== 0) {
              offsets.set(entry.feature.id, delta)
            }
            cursor = targetMin + entry.size
          }
        }

        if (offsets.size === 0) {
          return {}
        }

        for (const [featureId, delta] of offsets) {
          const dx = axis === 'x' ? delta : 0
          const dy = axis === 'y' ? delta : 0
          movedOffsetsDist.set(featureId, { dx, dy })
        }
        const nextFeatures = applyTranslatedFeatureOffsets(s.project, movedOffsetsDist)
        const nextProject = {
          ...s.project,
          features: nextFeatures,
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    addRectFeature: (name, x, y, w, h, depth) => {
      get().addFeature(buildShapeFeature(get().project, get().creationTarget, 'rect', rectProfile(x, y, w, h), name, depth))
    },

    addCircleFeature: (name, cx, cy, r, depth) => {
      get().addFeature(buildShapeFeature(get().project, get().creationTarget, 'circle', circleProfile(cx, cy, r), name, depth))
    },

    addEllipseFeature: (name, cx, cy, rx, ry, depth) =>
      addCannedShapeFeature(get(), name, { kind: ELLIPSE_CANNED_KIND, params: { rx, ry } },
        ellipseProfile(cx, cy, rx, ry), translateMatrix(cx, cy), depth),

    addPolygonFeature: (name, points, depth) => {
      get().addFeature(buildShapeFeature(get().project, get().creationTarget, 'polygon', polygonProfile(points), name, depth))
    },

    addSplineFeature: (name, points, depth) => {
      get().addFeature(buildShapeFeature(get().project, get().creationTarget, 'spline', splineProfile(points), name, depth))
    },

    addSlotFeature: (name, p1, p2, width, depth) => {
      const length = Math.hypot(p2.x - p1.x, p2.y - p1.y)
      const angle = Math.atan2(p2.y - p1.y, p2.x - p1.x)
      const centre = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 }
      addCannedShapeFeature(get(), name, { kind: SLOT_CANNED_KIND, params: { length, width } },
        slotProfile(p1, p2, width),
        multiplyMatrix(translateMatrix(centre.x, centre.y), rotateMatrix(angle)), depth)
    },

    addNgonFeature: (name, cx, cy, sides, circumradius, firstVertexAngle, depth) =>
      addCannedShapeFeature(get(), name,
        { kind: NGON_CANNED_KIND, params: { sides, size: circumradius, rotation: (firstVertexAngle * 180) / Math.PI } },
        ngonProfile(cx, cy, sides, circumradius, firstVertexAngle), translateMatrix(cx, cy), depth),

    addGearFeature: createAddGearFeatureAction(set, get),

    addRotaryPattern: createAddRotaryPatternAction(set, get),

    addRotarySolid: createAddRotarySolidAction(set, get),

    addRoundRectFeature: (name, x, y, w, h, corner, depth) =>
      addCannedShapeFeature(get(), name, { kind: ROUND_RECT_CANNED_KIND, params: { width: w, height: h, radius: corner } },
        roundedRectProfile({ x, y }, { x: x + w, y: y + h }, corner), translateMatrix(x, y), depth),

    addChamferRectFeature: (name, x, y, w, h, corner, depth) =>
      addCannedShapeFeature(get(), name, { kind: CHAMFER_RECT_CANNED_KIND, params: { width: w, height: h, chamfer: corner } },
        chamferedRectProfile({ x, y }, { x: x + w, y: y + h }, corner), translateMatrix(x, y), depth),

    expandTextFeature: (textFeatureId) => {
      const state = get()
      const textFeature = resolveFeatureInstance(state.project, textFeatureId)

      if (!textFeature || !textFeature.text) {
        return
      }

      const { folders, features, definitions } = expandTextFeature(state.project, textFeature)

      if (features.length === 0) {
        return
      }

      // Every generated glyph instance copies the text feature's authoring
      // face (`textExpansion.ts`) and is inserted directly, so a Square blank's
      // round-only Around sheet must refuse the expansion atomically — before
      // the folders, definitions, rows, selection and history are written, and
      // judged by the rows about to be created rather than the workspace face.
      // Ordinary Top and round-bar Around text expansion is unaffected
      // (issue #1016 C2-U1G). Glyphs are lines, so the square blank still
      // refuses them (issue #1112 decision 17).
      if (features.some((feature) => aroundSheetAuthoringRefused(state.project, feature.authoringFace, featureOperation(state.project, feature)))) {
        return
      }

      set((s) => insertGeneratedExpansion(s, textFeatureId, { folders, features, definitions }))
    },

    expandCannedFeature: (cannedFeatureId) => {
      const state = get()
      const cannedFeature = resolveFeatureInstance(state.project, cannedFeatureId)

      if (!cannedFeature || !cannedFeature.canned) {
        return
      }

      // A model kind is not expandable: expansion would freeze the mesh and
      // discard the parameters that regenerate it (#1112 A2).
      if (!cannedShapeIsExpandable(cannedFeature.canned)) {
        return
      }

      const { folders, features, definitions } = expandCannedFeature(state.project, cannedFeature)

      if (features.length === 0) {
        return
      }

      // Same atomic face check as Text: the plain outlines copy the canned
      // feature's face and are inserted directly, bypassing `addFeature`.
      if (features.some((feature) => aroundSheetAuthoringRefused(state.project, feature.authoringFace, featureOperation(state.project, feature)))) {
        return
      }

      set((s) => insertGeneratedExpansion(s, cannedFeatureId, { folders, features, definitions }))
    },
  }
}
