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

import { modelAlignmentDelta, modelMoveDelta, placeModelInstances } from '../helpers/modelPlacement'
import type { StateCreator } from 'zustand'
import type { Clamp, FeatureDefinition, FeatureFolder, FeatureInstance, Point, Project, SketchFeature, Tab } from '../../types/project'
import {
  cloneProject,
  projectsEqual,
  syncFeatureTreeProject,
} from '../helpers/normalize'
import {
  cutFeaturesByCutterGrouped,
  insertDerivedFeaturesAfterSources,
  insertDerivedFeatureTreeEntries,
} from '../helpers/derivedFeatures'
import type { DerivedFeatureGroup } from '../helpers/derivedFeatures'
import { createFeatureInstance, gcOrphanedDefinitions } from '../helpers/featureDefinitions'
import { nextUniqueGeneratedId } from '../helpers/ids'
import type { ProjectStore } from '../types'
import { transformProfile } from '../../geometry/profile'
import { translateClamp, translateTab } from '../helpers/transform'
import { moveDelta, multiplyMatrix } from '../helpers/instanceTransforms'
import { moveCannedRotaryFeatures, rotaryCopyStepDelta, rotaryMoveTranslateDelta } from '../helpers/rotaryMove'
import {
  mirrorFeatureFromReference,
  resizeBackdropFromReference,
  resizeFeatureFromReference,
  rotateBackdropFromReference,
  rotateFeatureFromReference,
} from '../helpers/referenceTransforms'
import {
  buildCopiedClamps,
  buildCopiedFeatures,
  buildCopiedTabs,
  buildMirroredCopies,
  buildRotatedCopies,
  extractClonedDefinitions,
  type ReferencedSketchFeature,
} from '../helpers/copyFeatures'
import { uniqueFolderName } from '../helpers/naming'
import {
  commitResolvedInstances,
  resolveFeatureInstance,
  resolveFeatureInstances,
  resolvedProjectFeatures,
  restoreResolvedFeatureMetadata,
  type ResolvedSketchFeature,
} from '../helpers/resolveFeatures'
import { aroundSheetAuthoringRefused, featureOperation } from '../helpers/activeFace'
import { isCannedFeature } from '../../cannedShapes'

export interface PendingCompletionSliceDependencies {
  clearStaleConstraints: (features: SketchFeature[], movedIds: Set<string>) => SketchFeature[]
  propagateConstraintsOnTranslate: (features: SketchFeature[], movedOffsets: Map<string, { dx: number; dy: number }>) => SketchFeature[]
  propagateConstraintsOnRotate: (features: SketchFeature[], movedRotations: Map<string, { pivot: Point, angle: number }>) => SketchFeature[]
  validateAllConstraints: (features: SketchFeature[]) => SketchFeature[]
  previewOffsetFeatures: (project: Project, featureIds: string[], distance: number) => { features: SketchFeature[]; definitions: FeatureDefinition[] }
  createDerivedFeature: (
    project: Project,
    baseFeature: SketchFeature,
    profile: SketchFeature['sketch']['profile'],
    operation: SketchFeature['operation'],
    name: string,
  ) => { feature: SketchFeature; definition: FeatureDefinition }
}

export type PendingCompletionSlice = Pick<
  ProjectStore,
  | 'completePendingMove'
  | 'completePendingTransform'
  | 'completePendingOffset'
  | 'completePendingShapeAction'
>

function featureById(project: Project, id: string): ResolvedSketchFeature | null {
  return resolveFeatureInstance(project, id)
}

function instanceFromReferencedDraft(feature: ReferencedSketchFeature): FeatureInstance {
  return createFeatureInstance(
    feature,
    feature.definitionId,
    feature.transform,
  )
}

/**
 * Whether a derived-creation result would author new geometry on a round-only
 * Around sheet (issue #1016 C2-U1F, extended by C2-U1G). Offset and cut keep
 * their source's {@link SketchFeature.authoringFace}, and copies spread their
 * source row (`copyFeatures.ts`), so the resulting faces are what the policy
 * judges — not the current workspace face. All of these insert directly rather
 * than through `addFeature`. An unset face means Top and is never refused, and
 * a derived region or construction row never cuts the sheet, so it is admitted
 * there (issue #1112 decision 17).
 */
function derivedAroundAuthoringRefused(project: Project, features: readonly SketchFeature[]): boolean {
  return features.some((feature) => aroundSheetAuthoringRefused(project, feature.authoringFace ?? 'top', featureOperation(project, feature)))
}

/**
 * Whether completion of a pending Join would create an Around-derived row on a
 * square blank (issue #1016 C2-U1F). `mergeSelectedFeatures` derives from its
 * anchor, so the anchor's face is the resulting face; this pre-check runs
 * before the join branch's `selectFeatures` and pending clear, which happen
 * ahead of the merge itself.
 */
function pendingJoinWouldAuthorRefusedAround(project: Project, entityIds: string[]): boolean {
  const features = resolveFeatureInstances(project, entityIds)
    .filter((feature) => feature.sketch.profile.closed)
  return features.length >= 2 && aroundSheetAuthoringRefused(project, features[0].authoringFace, featureOperation(project, features[0]))
}

export function createPendingCompletionSlice(
  set: Parameters<StateCreator<ProjectStore>>[0],
  get: Parameters<StateCreator<ProjectStore>>[1],
  deps: PendingCompletionSliceDependencies,
): PendingCompletionSlice {
  return {
    completePendingMove: (toPoint, copyCount = 1) =>
      set((s) => {
        if (!s.pendingMove?.fromPoint) {
          return {}
        }

        const { entityIds, entityType, fromPoint, mode } = s.pendingMove
        if (s.pendingMove.modelPlacementBounds) {
          const project = placeModelInstances(s.project, entityIds, modelMoveDelta(fromPoint, toPoint))
          return project === s.project ? { pendingMove: null } : {
            project,
            pendingMove: null,
            history: {
              past: [...s.history.past, cloneProject(s.project)].slice(-100),
              future: [],
              transactionStart: null,
            },
          }
        }
        let dx = toPoint.x - fromPoint.x
        let dy = toPoint.y - fromPoint.y

        if (Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9) {
          return { pendingMove: null }
        }

        const normalizedCopyCount = Math.max(1, Math.floor(copyCount))
        if (entityType === 'backdrop') {
          if (!s.project.backdrop || mode !== 'move') {
            return { pendingMove: null }
          }

          const nextProject = {
            ...s.project,
            backdrop: {
              ...s.project.backdrop,
              center: {
                x: s.project.backdrop.center.x + dx,
                y: s.project.backdrop.center.y + dy,
              },
            },
            meta: { ...s.project.meta, modified: new Date().toISOString() },
          }

          if (projectsEqual(nextProject, s.project)) {
            return { pendingMove: null }
          }

          return {
            project: nextProject,
            pendingMove: null,
            history: {
              past: [...s.history.past, cloneProject(s.project)].slice(-100),
              future: [],
              transactionStart: null,
            },
          }
        }

        if (entityType === 'feature') {
          // A canned rotary feature (Turn, Polygon, Thread, Flutes) moves its
          // *band* along the bar, not a free 2D offset (issue #1112 rt6-d item
          // 42). The projection lives in `rotaryMove.ts`, which the canvas
          // preview calls too, so what is drawn during the drag is what is
          // stored: the start the edit panel shows, the regenerated model and
          // every Thread/Flutes following a Turn. `null` means "not this kind of
          // move", and the generic translate below runs unchanged.
          if (mode === 'move') {
            const rotaryMove = moveCannedRotaryFeatures(s.project, entityIds, fromPoint, toPoint)
            if (rotaryMove) {
              if (projectsEqual(rotaryMove, s.project)) {
                return { pendingMove: null }
              }
              return {
                project: { ...rotaryMove, meta: { ...rotaryMove.meta, modified: new Date().toISOString() } },
                pendingMove: null,
                history: {
                  past: [...s.history.past, cloneProject(s.project)].slice(-100),
                  future: [],
                  transactionStart: null,
                },
              }
            }
          }

          // A copy of a canned rotary feature is placed like a move of one
          // (issue #1112 rt7-f): Frank's copy slid off the bar's axis while a
          // move of the same shape stayed on it. The copy is still a new row
          // and the source band still stays where it is — what changes is only
          // *where* the row lands: the same projected, clamped displacement the
          // preview drew, so a copy travels along the bar, keeps within its
          // ends, and every kind's copy stays a band on the axis. A
          // non-rotary selection gets its own displacement back unchanged. For
          // a move this is also the fallback when the shared band cannot be
          // written (a linked copy outside the selection, or a start the
          // kind's own generator refuses — the reviews of rt6-d), so what the
          // outline was dragged to is still what is stored.
          const projected = rotaryMoveTranslateDelta(s.project, entityIds, dx, dy)
          dx = projected.dx
          dy = projected.dy

          const sourceFeatures = entityIds
            .map((featureId) => featureById(s.project, featureId))
            .filter((feature): feature is ResolvedSketchFeature => feature !== null)
          if (sourceFeatures.length !== entityIds.length) {
            return { pendingMove: null }
          }

          const effectiveCopyMode = s.pendingMove.copyMode ?? s.project.meta.copyMode

          const createdFeatures =
            mode === 'copy'
              ? buildCopiedFeatures(
                  sourceFeatures,
                  resolvedProjectFeatures(s.project),
                  dx,
                  dy,
                  normalizedCopyCount,
                  s.project.featureDefinitions,
                  effectiveCopyMode,
                  // Each copy is placed from where the one before it landed, so
                  // the bar's clamp applies to every placement rather than to
                  // the first one only (issue #1112 rt7-f review).
                  (step) => rotaryCopyStepDelta(s.project, entityIds, dx, dy, step),
                )
              : []

          // Merge cloned definitions for independent copies.
          const clonedDefs = mode === 'copy' ? extractClonedDefinitions(createdFeatures) : {}
          // Strip the _clonedDefinition temporary key from created features.
          const cleanedCreatedFeatures = mode === 'copy'
            ? createdFeatures.map((f) => {
                const { _clonedDefinition, ...rest } = f
                return rest
              })
            : []

          // A copy preserves its source's authoring face (`copyFeatures.ts`
          // spreads the source row) and is inserted directly, so a Square
          // blank's round-only Around sheet must refuse the whole completion.
          // Judged by the rows about to be created, never the workspace face,
          // so moving the workspace to Top cannot bypass it. In-place moves and
          // the clamp/tab/backdrop branches create no rows and stay allowed
          // (issue #1016 C2-U1G).
          if (derivedAroundAuthoringRefused(s.project, cleanedCreatedFeatures)) {
            return {}
          }

          // Detect group copy: the sources are the ENTIRE membership of one
          // grouped folder. Only then do the copies get their own new grouped
          // folder. Copying a subset (e.g. a single member) keeps the copies
          // in the original's folder instead — buildCopiedFeatures already
          // preserves each source's folderId.
          let finalCreatedFeatures: ReferencedSketchFeature[] = cleanedCreatedFeatures
          let groupCopyFolder: FeatureFolder | null = null

          if (mode === 'copy' && cleanedCreatedFeatures.length > 0) {
            const firstFolderId = sourceFeatures[0].folderId
            if (
              firstFolderId != null &&
              sourceFeatures.every((f) => f.folderId === firstFolderId)
            ) {
              const sourceFolder = s.project.featureFolders.find(
                (f) => f.id === firstFolderId,
              )
              const sourceIdSet = new Set(sourceFeatures.map((f) => f.id))
              const copiesWholeGroup = s.project.features
                .filter((f) => f.folderId === firstFolderId)
                .every((f) => sourceIdSet.has(f.id))
              if (sourceFolder?.grouped === true && copiesWholeGroup) {
                const newFolderId = nextUniqueGeneratedId(s.project, 'fd')
                const newFolderName = uniqueFolderName(
                  `${sourceFolder.name} Copy`,
                  s.project.featureFolders,
                )
                groupCopyFolder = {
                  id: newFolderId,
                  name: newFolderName,
                  collapsed: false,
                  section: sourceFolder.section,
                  grouped: true,
                }
                finalCreatedFeatures = cleanedCreatedFeatures.map((f) => ({
                  ...f,
                  folderId: newFolderId,
                }))
              }
            }
          }

          const isGroupCopy = groupCopyFolder !== null
          const createdInstances = finalCreatedFeatures.map(instanceFromReferencedDraft)

          const translatedFeatures =
            mode === 'copy'
              ? []
              : resolvedProjectFeatures(s.project).map((feature) => {
                  if (!entityIds.includes(feature.id) || feature.locked) {
                    return feature
                  }

                  return {
                    ...feature,
                    sketch: {
                      ...feature.sketch,
                      origin: ['text', 'stl'].includes(feature.kind)
                        ? { x: feature.sketch.origin.x + dx, y: feature.sketch.origin.y + dy }
                        : feature.sketch.origin,
                      profile: transformProfile(feature.sketch.profile, (p) => ({ x: p.x + dx, y: p.y + dy })),
                    },
                    transform: multiplyMatrix(moveDelta(dx, dy), feature.transform),
                  }
                })
          const resolvedFeatures =
            mode === 'copy'
              ? []
              : restoreResolvedFeatureMetadata(
                  translatedFeatures,
                  deps.validateAllConstraints(deps.propagateConstraintsOnTranslate(
                    translatedFeatures,
                    new Map(entityIds.filter((id) => !s.project.features.find((f) => f.id === id)?.locked).map((id) => [id, { dx, dy }])),
                  )),
                )
          const nextFeatureDefinitions = {
            ...s.project.featureDefinitions,
            ...clonedDefs,
          }
          const nextProject = {
            ...s.project,
            features: mode === 'copy'
              ? [...s.project.features, ...createdInstances]
              : commitResolvedInstances(s.project, resolvedFeatures),
            featureDefinitions: nextFeatureDefinitions,
            featureFolders:
              isGroupCopy
                ? [...s.project.featureFolders, groupCopyFolder!]
                : s.project.featureFolders,
            featureTree:
              isGroupCopy
                ? [
                    ...s.project.featureTree,
                    { type: 'folder' as const, folderId: groupCopyFolder!.id },
                  ]
                : mode === 'copy'
                  ? [
                      ...s.project.featureTree,
                      // Foldered copies get no root entry — folder children
                      // render from the features array, and a stray root
                      // entry would double-list them.
                      ...createdInstances
                        .filter((feature) => feature.folderId === null)
                        .map((feature) => ({ type: 'feature' as const, featureId: feature.id })),
                    ]
                  : s.project.featureTree,
            meta: { ...s.project.meta, modified: new Date().toISOString() },
          }

          if (projectsEqual(nextProject, s.project)) {
            return { pendingMove: null }
          }

          return {
            project: nextProject,
            pendingMove: null,
            selection:
              mode === 'copy'
                ? {
                    ...s.selection,
                    selectedFeatureId: finalCreatedFeatures.at(-1)?.id ?? s.selection.selectedFeatureId,
                    selectedFeatureIds: finalCreatedFeatures.map((f) => f.id),
                    selectedNode: isGroupCopy
                      ? { type: 'folder', folderId: groupCopyFolder!.id }
                      : finalCreatedFeatures.at(-1)
                        ? { type: 'feature', featureId: finalCreatedFeatures.at(-1)!.id }
                        : s.selection.selectedNode,
                    groupFolderId: isGroupCopy ? groupCopyFolder!.id : undefined,
                  }
                : s.selection,
            history: {
              past: [...s.history.past, cloneProject(s.project)].slice(-100),
              future: [],
              transactionStart: null,
            },
          }
        }

        if (entityType === 'tab') {
          const sourceTabs = entityIds
            .map((tabId) => s.project.tabs.find((tab) => tab.id === tabId) ?? null)
            .filter((tab): tab is Tab => tab !== null)
          if (sourceTabs.length !== entityIds.length) {
            return { pendingMove: null }
          }

          const createdTabs =
            mode === 'copy'
              ? buildCopiedTabs(sourceTabs, s.project.tabs, s.project, dx, dy, normalizedCopyCount)
              : []

          const nextProject = {
            ...s.project,
            tabs:
              mode === 'copy'
                ? [...s.project.tabs, ...createdTabs]
                : s.project.tabs.map((tab) => (
                    entityIds.includes(tab.id) ? translateTab(tab, dx, dy) : tab
                  )),
            meta: { ...s.project.meta, modified: new Date().toISOString() },
          }

          if (projectsEqual(nextProject, s.project)) {
            return { pendingMove: null }
          }

          return {
            project: nextProject,
            pendingMove: null,
            selection:
              mode === 'copy'
                ? {
                    ...s.selection,
                    selectedFeatureId: null,
                    selectedFeatureIds: [],
                    selectedTabIds: createdTabs.map((t) => t.id),
                    selectedClampIds: [],
                    selectedNode: createdTabs.at(-1)
                      ? { type: 'tab', tabId: createdTabs.at(-1)!.id }
                      : s.selection.selectedNode,
                  }
                : s.selection,
            history: {
              past: [...s.history.past, cloneProject(s.project)].slice(-100),
              future: [],
              transactionStart: null,
            },
          }
        }

        const sourceClamps = entityIds
          .map((clampId) => s.project.clamps.find((clamp) => clamp.id === clampId) ?? null)
          .filter((clamp): clamp is Clamp => clamp !== null)
        if (sourceClamps.length !== entityIds.length) {
          return { pendingMove: null }
        }

        const createdClamps =
          mode === 'copy'
            ? buildCopiedClamps(sourceClamps, s.project.clamps, s.project, dx, dy, normalizedCopyCount)
            : []

        const nextProject = {
          ...s.project,
          clamps:
            mode === 'copy'
              ? [...s.project.clamps, ...createdClamps]
              : s.project.clamps.map((clamp) => (
                  entityIds.includes(clamp.id) ? translateClamp(clamp, dx, dy) : clamp
                )),
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }

        if (projectsEqual(nextProject, s.project)) {
          return { pendingMove: null }
        }

        return {
          project: nextProject,
          pendingMove: null,
          selection:
            mode === 'copy'
              ? {
                  ...s.selection,
                  selectedFeatureId: null,
                  selectedFeatureIds: [],
                  selectedTabIds: [],
                  selectedClampIds: createdClamps.map((c) => c.id),
                  selectedNode: createdClamps.at(-1)
                    ? { type: 'clamp', clampId: createdClamps.at(-1)!.id }
                    : s.selection.selectedNode,
                }
              : s.selection,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    completePendingTransform: (previewPoint, copyCount = 1) =>
      set((s) => {
        const pendingTransform = s.pendingTransform
        if (!pendingTransform?.referenceStart || !pendingTransform.referenceEnd) {
          return {}
        }

        if (pendingTransform.modelAlignment) {
          const delta = modelAlignmentDelta(pendingTransform.referenceStart, pendingTransform.referenceEnd, previewPoint)
          const project = placeModelInstances(s.project, pendingTransform.entityIds, delta)
          return project === s.project ? { pendingTransform: null } : {
            project,
            pendingTransform: null,
            history: {
              past: [...s.history.past, cloneProject(s.project)].slice(-100),
              future: [],
              transactionStart: null,
            },
          }
        }
        if (pendingTransform.entityType === 'backdrop') {
          if (!s.project.backdrop) {
            return { pendingTransform: null }
          }
          if (pendingTransform.mode === 'mirror') {
            return { pendingTransform: null }
          }

          const nextBackdrop =
            pendingTransform.mode === 'resize'
              ? resizeBackdropFromReference(s.project.backdrop, pendingTransform.referenceStart, pendingTransform.referenceEnd, previewPoint)
              : rotateBackdropFromReference(s.project.backdrop, pendingTransform.referenceStart, pendingTransform.referenceEnd, previewPoint)

          if (!nextBackdrop) {
            return { pendingTransform: null }
          }

          const nextProject = {
            ...s.project,
            backdrop: nextBackdrop,
            meta: { ...s.project.meta, modified: new Date().toISOString() },
          }

          if (projectsEqual(nextProject, s.project)) {
            return { pendingTransform: null }
          }

          return {
            project: nextProject,
            pendingTransform: null,
            history: {
              past: [...s.history.past, cloneProject(s.project)].slice(-100),
              future: [],
              transactionStart: null,
            },
          }
        }

        const sourceFeatures = pendingTransform.entityIds
          .map((featureId) => featureById(s.project, featureId))
          .filter((feature): feature is ResolvedSketchFeature => feature !== null)
        if (sourceFeatures.length !== pendingTransform.entityIds.length) {
          return { pendingTransform: null }
        }

        // Rotate+copy: keep originals and add rotated copies
        if (pendingTransform.mode === 'rotate' && pendingTransform.keepOriginals) {
          const startVector = {
            x: pendingTransform.referenceEnd.x - pendingTransform.referenceStart.x,
            y: pendingTransform.referenceEnd.y - pendingTransform.referenceStart.y,
          }
          const endVector = {
            x: previewPoint.x - pendingTransform.referenceStart.x,
            y: previewPoint.y - pendingTransform.referenceStart.y,
          }
          const cross = startVector.x * endVector.y - startVector.y * endVector.x
          const dot = startVector.x * endVector.x + startVector.y * endVector.y
          const angle = Math.atan2(cross, dot)
          if (!Number.isFinite(angle) || Math.abs(angle) < 1e-9) {
            return { pendingTransform: null }
          }
          const normalizedCopyCount = Math.max(1, Math.floor(copyCount))
          const createdFeatures = buildRotatedCopies(
            sourceFeatures,
            resolvedProjectFeatures(s.project),
            pendingTransform.referenceStart,
            angle,
            normalizedCopyCount,
          )
          if (createdFeatures.length === 0) {
            return { pendingTransform: null }
          }
          // Rotated copies keep their source's authoring face and are inserted
          // directly, so a Square blank's round-only Around sheet refuses the
          // rotation before any write. In-place rotate stays allowed — it
          // creates no rows (#1016 C2-U1G).
          if (derivedAroundAuthoringRefused(s.project, createdFeatures)) {
            return {}
          }
          const createdInstances = createdFeatures.map(instanceFromReferencedDraft)
          const nextProject = {
            ...s.project,
            features: [...s.project.features, ...createdInstances],
            featureTree: [
              ...s.project.featureTree,
              // Copies keep their source's folderId; only root copies get a
              // tree entry (folder children render from the features array).
              ...createdInstances
                .filter((feature) => feature.folderId === null)
                .map((feature) => ({ type: 'feature' as const, featureId: feature.id })),
            ],
            meta: { ...s.project.meta, modified: new Date().toISOString() },
          }
          return {
            project: nextProject,
            pendingTransform: null,
            selection: {
              ...s.selection,
              selectedFeatureId: createdFeatures.at(-1)?.id ?? s.selection.selectedFeatureId,
              selectedFeatureIds: createdFeatures.map((f) => f.id),
              selectedNode: createdFeatures.at(-1)
                ? { type: 'feature', featureId: createdFeatures.at(-1)!.id }
                : s.selection.selectedNode,
            },
            history: {
              past: [...s.history.past, cloneProject(s.project)].slice(-100),
              future: [],
              transactionStart: null,
            },
          }
        }

        // Mirror+copy: keep originals and add one mirrored copy of each selected feature.
        if (pendingTransform.mode === 'mirror' && pendingTransform.keepOriginals) {
          const createdFeatures = buildMirroredCopies(
            sourceFeatures,
            resolvedProjectFeatures(s.project),
            pendingTransform.referenceStart,
            pendingTransform.referenceEnd,
          )
          if (createdFeatures.length === 0) {
            return { pendingTransform: null }
          }
          // Mirrored copies keep their source's authoring face and are inserted
          // directly, so a Square blank's round-only Around sheet refuses the
          // mirror before any write. In-place mirror stays allowed — it
          // creates no rows (#1016 C2-U1G).
          if (derivedAroundAuthoringRefused(s.project, createdFeatures)) {
            return {}
          }
          const createdInstances = createdFeatures.map(instanceFromReferencedDraft)
          const nextProject = {
            ...s.project,
            features: [...s.project.features, ...createdInstances],
            featureTree: [
              ...s.project.featureTree,
              // Copies keep their source's folderId; only root copies get a
              // tree entry (folder children render from the features array).
              ...createdInstances
                .filter((feature) => feature.folderId === null)
                .map((feature) => ({ type: 'feature' as const, featureId: feature.id })),
            ],
            meta: { ...s.project.meta, modified: new Date().toISOString() },
          }
          return {
            project: nextProject,
            pendingTransform: null,
            selection: {
              ...s.selection,
              selectedFeatureId: createdFeatures.at(-1)?.id ?? s.selection.selectedFeatureId,
              selectedFeatureIds: createdFeatures.map((f) => f.id),
              selectedNode: createdFeatures.at(-1)
                ? { type: 'feature', featureId: createdFeatures.at(-1)!.id }
                : s.selection.selectedNode,
            },
            history: {
              past: [...s.history.past, cloneProject(s.project)].slice(-100),
              future: [],
              transactionStart: null,
            },
          }
        }

        const transformedFeatures = new Map<string, SketchFeature>()
        for (const feature of sourceFeatures) {
          const transformed =
            pendingTransform.mode === 'resize'
              ? resizeFeatureFromReference(feature, pendingTransform.referenceStart, pendingTransform.referenceEnd, previewPoint)
              : pendingTransform.mode === 'rotate'
                ? rotateFeatureFromReference(feature, pendingTransform.referenceStart, pendingTransform.referenceEnd, previewPoint)
                : mirrorFeatureFromReference(feature, pendingTransform.referenceStart, pendingTransform.referenceEnd)
          if (!transformed) {
            return { pendingTransform: null }
          }
          transformedFeatures.set(feature.id, transformed)
        }

        const movedTransformedIds = new Set(transformedFeatures.keys())
        const sourceResolvedFeatures = resolvedProjectFeatures(s.project)
        const nextFeatures = sourceResolvedFeatures.map((feature) => {
          const transformed = transformedFeatures.get(feature.id)
          if (!transformed) return feature
          return { ...feature, ...transformed }
        })
        let resolvedFeatures
        if (pendingTransform.mode === 'rotate') {
          const startVector = {
            x: pendingTransform.referenceEnd.x - pendingTransform.referenceStart.x,
            y: pendingTransform.referenceEnd.y - pendingTransform.referenceStart.y,
          }
          const endVector = {
            x: previewPoint.x - pendingTransform.referenceStart.x,
            y: previewPoint.y - pendingTransform.referenceStart.y,
          }
          const cross = startVector.x * endVector.y - startVector.y * endVector.x
          const dot = startVector.x * endVector.x + startVector.y * endVector.y
          const angle = Math.atan2(cross, dot)
          const pivot = pendingTransform.referenceStart
          const movedRotations = new Map([...movedTransformedIds].map(id => [id, { pivot, angle }]))
          resolvedFeatures = restoreResolvedFeatureMetadata(
            nextFeatures,
            deps.validateAllConstraints(deps.propagateConstraintsOnRotate(nextFeatures, movedRotations)),
          )
        } else {
          resolvedFeatures = restoreResolvedFeatureMetadata(
            nextFeatures,
            deps.validateAllConstraints(deps.clearStaleConstraints(nextFeatures, movedTransformedIds)),
          )
        }
        const nextProject = {
          ...s.project,
          features: commitResolvedInstances(s.project, resolvedFeatures),
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }

        if (projectsEqual(nextProject, s.project)) {
          return { pendingTransform: null }
        }

        return {
          project: nextProject,
          pendingTransform: null,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    completePendingOffset: (distance) => {
      const state = get()
      if (!state.pendingOffset) {
        return []
      }

      // The interactive path must refuse exactly as `offsetSelectedFeatures`
      // does: a pending request can outlive a selection change, and an offset
      // would freeze a canned shape's generated outlines. Leave the pending
      // request untouched, like the Around-authoring refusal below (#1112 A2).
      if (resolveFeatureInstances(state.project, state.pendingOffset.entityIds).some(isCannedFeature)) {
        return []
      }

      const offsetResult = deps.previewOffsetFeatures(state.project, state.pendingOffset.entityIds, distance)
      const createdFeatures = offsetResult.features
      // A stale request started on a round bar may complete after the blank
      // became square: its derived features keep the source's Around face and
      // are inserted directly, so refuse atomically and leave the pending
      // request, selection, project and history untouched (#1016 C2-U1F).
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
        set({ pendingOffset: null })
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
          pendingOffset: null,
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

    completePendingShapeAction: () => {
      const state = get()
      const pendingShapeAction = state.pendingShapeAction
      if (!pendingShapeAction) {
        return []
      }

      if (pendingShapeAction.kind === 'join') {
        if (pendingShapeAction.entityIds.length < 2) {
          return []
        }

        // A pending Join can outlive a selection change, so the completion
        // refuses a canned member even when the start did not see one. No
        // state is written before this point (#1112 A2).
        if (resolveFeatureInstances(state.project, pendingShapeAction.entityIds).some(isCannedFeature)) {
          return []
        }

        // Refuse before `selectFeatures` or clearing the pending request: a
        // Join whose anchor is Around-authored would insert new Around rows on
        // a square blank (issue #1016 C2-U1F), and the atomic contract leaves
        // selection and the pending request unchanged.
        if (pendingJoinWouldAuthorRefusedAround(state.project, pendingShapeAction.entityIds)) {
          return []
        }

        state.selectFeatures(pendingShapeAction.entityIds)
        const result = get().mergeSelectedFeatures(pendingShapeAction.keepOriginals)
        set({ pendingShapeAction: null })
        return result
      }

      if (pendingShapeAction.cutterIds.length === 0 || pendingShapeAction.targetIds.length === 0) {
        return []
      }

      // The same stale-request rule as Join: a canned cutter or target refuses
      // the completion before any cut, selection or pending write (#1112 A2).
      if (resolveFeatureInstances(
        state.project,
        [...pendingShapeAction.cutterIds, ...pendingShapeAction.targetIds],
      ).some(isCannedFeature)) {
        return []
      }

      const cutters = pendingShapeAction.cutterIds
        .map((cId) => featureById(state.project, cId))
        .filter((feature): feature is ResolvedSketchFeature => feature !== null)
      const targets = pendingShapeAction.targetIds
        .map((featureId) => featureById(state.project, featureId))
        .filter((feature): feature is ResolvedSketchFeature => feature !== null)
      if (cutters.length !== pendingShapeAction.cutterIds.length || targets.length !== pendingShapeAction.targetIds.length) {
        return []
      }

      const cutResult = cutFeaturesByCutterGrouped(
        state.project,
        cutters,
        targets,
        deps.createDerivedFeature,
      )
      const createdGroups: DerivedFeatureGroup[] = cutResult.groups
      const createdFeatures = createdGroups.flatMap((group) => group.features)
      // A cut keeps each target's Around face and is inserted directly; refuse
      // before the direct set and leave the pending request unchanged
      // (issue #1016 C2-U1F).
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
            throw new Error(`Missing cut definition for feature ${feature.id}`)
          }
          return createFeatureInstance(feature, definition.id)
        }),
      }))
      if (createdFeatures.length === 0) {
        set({ pendingShapeAction: null })
        return []
      }

      set((s) => {
        const idsToReplace = new Set(
          pendingShapeAction.keepOriginals
            ? []
            : pendingShapeAction.targetIds,
        )
        const nextFeatures = insertDerivedFeaturesAfterSources(s.project.features, createdInstanceGroups, idsToReplace)
        const nextFeatureTree = insertDerivedFeatureTreeEntries(s.project.featureTree, s.project.features, createdInstanceGroups, idsToReplace)
        const nextDefinitions = { ...s.project.featureDefinitions }
        for (const definition of cutResult.definitions) {
          nextDefinitions[definition.id] = definition
        }
        const finalDefinitions = pendingShapeAction.keepOriginals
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
          pendingShapeAction: null,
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
  }
}
