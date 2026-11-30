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
import type { Clamp, Project, Tab } from '../../types/project'
import { largestConnectedOverlapGroup } from '../helpers/clipping'
import { selectedClosedFeaturesFromIds } from '../helpers/derivedFeatures'
import { nextPlacementSession } from '../helpers/ids'
import { selectionQualifiesAsCutCutter, selectionQualifiesForImmediateJoin } from '../helpers/shapeActionEligibility'
import type { ProjectStore } from '../types'
import { resolveFeatureInstance, resolveFeatureInstances, type ResolvedSketchFeature } from '../helpers/resolveFeatures'
import { isCannedFeature } from '../../cannedShapes'
import { cannedShapeTransformRefusal } from '../helpers/cannedShapeActions'
import { getStockBounds } from '../../types/project'
import { cloneProject } from '../helpers/normalize'
import {
  centerModelInstancesZ, footprintCenter, modelMoveDelta, modelPlacementBounds, modelPlacementFeatures,
  modelPlacementOverhang, placeModelInstances,
} from '../helpers/modelPlacement'

export type PendingActionsSlice = Pick<
  ProjectStore,
  | 'pendingMove'
  | 'pendingTransform'
  | 'pendingOffset'
  | 'pendingShapeAction'
  | 'startMoveFeature'
  | 'startModelPlacement'
  | 'applyModelLayFlat'
  | 'startCopyFeature'
  | 'startResizeFeature'
  | 'startRotateFeature'
  | 'startMirrorFeature'
  | 'startMoveBackdrop'
  | 'startResizeBackdrop'
  | 'startRotateBackdrop'
  | 'startJoinSelectedFeatures'
  | 'startCutSelectedFeatures'
  | 'startOffsetSelectedFeatures'
  | 'startMoveClamp'
  | 'startCopyClamp'
  | 'startMoveTab'
  | 'startCopyTab'
  | 'cancelPendingMove'
  | 'cancelPendingTransform'
  | 'cancelPendingShapeAction'
  | 'confirmCutCutters'
  | 'setPendingShapeActionKeepOriginals'
  | 'setPendingTransformKeepOriginals'
  | 'cancelPendingOffset'
  | 'setPendingMoveFrom'
  | 'setPendingMoveTo'
  | 'setPendingTransformReferenceStart'
  | 'setPendingTransformReferenceEnd'
>

function featureById(project: Project, id: string): ResolvedSketchFeature | null {
  return resolveFeatureInstance(project, id)
}

function clampById(project: Project, id: string): Clamp | null {
  return project.clamps.find((clamp) => clamp.id === id) ?? null
}

function tabById(project: Project, id: string): Tab | null {
  return project.tabs.find((tab) => tab.id === id) ?? null
}

export function createPendingActionsSlice(
  set: Parameters<StateCreator<ProjectStore>>[0],
  get: Parameters<StateCreator<ProjectStore>>[1],
): PendingActionsSlice {
  return {
    pendingMove: null,
    pendingTransform: null,
    pendingOffset: null,
    pendingShapeAction: null,

    applyModelLayFlat: (source, draft, confirmIndependence) => {
      const state = get()
      if (state.project !== source || (draft.needsIndependentCopies && !confirmIndependence)) return false
      if (draft.project === source) return true
      set({
        project: { ...draft.project, meta: { ...source.meta, modified: new Date().toISOString() } },
        history: {
          past: [...state.history.past, cloneProject(source)].slice(-100),
          future: [],
          transactionStart: null,
        },
      })
      return true
    },

    startModelPlacement: (ids, action) => {
      const featureIds = [...new Set(ids)]
      const state = get()
      const features = modelPlacementFeatures(state.project, featureIds)
      if (!features || features.some((feature) => feature.locked)) return 'unavailable'
      if (action === 'centerZ') {
        const centered = centerModelInstancesZ(state.project, features)
        if (!centered) return 'unavailable'
        if (centered.project !== state.project) {
          set({
            project: centered.project,
            history: {
              past: [...state.history.past, cloneProject(state.project)].slice(-100),
              future: [],
              transactionStart: null,
            },
          })
        }
        return centered.overhang ? 'overhangZ' : 'fits'
      }
      const bounds = modelPlacementBounds(state.project, features)
      if (!bounds) return 'unavailable'

      if (action === 'center') {
        const delta = modelMoveDelta(footprintCenter(bounds), footprintCenter(getStockBounds(state.project.stock)))
        // Loaded mesh coordinates use Float32. A sub-ULP center correction would
        // write a new pose without moving the rendered or machined footprint.
        const tolerance = 1e-7 * Math.max(1, ...Object.values(bounds).map(Math.abs))
        const project = Math.hypot(delta.e, delta.f) > tolerance
          ? placeModelInstances(state.project, featureIds, delta)
          : state.project
        if (project !== state.project) {
          set({
            project,
            history: {
              past: [...state.history.past, cloneProject(state.project)].slice(-100),
              future: [],
              transactionStart: null,
            },
          })
        }
        return modelPlacementOverhang(state.project, features, delta) ? 'overhang' : 'fits'
      }

      const session = nextPlacementSession()
      set({
        pendingAdd: null,
        sketchEditSession: null,
        pendingOffset: null,
        pendingShapeAction: null,
        pendingMove: action === 'position' ? {
          mode: 'move', entityType: 'feature', entityIds: featureIds,
          fromPoint: footprintCenter(bounds), toPoint: null, session,
          modelPlacementBounds: bounds,
        } : null,
        pendingTransform: action === 'align' ? {
          mode: 'rotate', entityType: 'feature', entityIds: featureIds,
          referenceStart: null, referenceEnd: null, keepOriginals: false, session,
          modelAlignment: true,
        } : null,
      })
      return 'fits'
    },

    startMoveFeature: (featureId) =>
      set((s) => {
        const featureIds = s.selection.selectedFeatureIds.includes(featureId)
          ? s.selection.selectedFeatureIds
          : [featureId]
        const features = featureIds
          .map((id) => featureById(s.project, id))
          .filter((feature): feature is ResolvedSketchFeature => feature !== null)
        if (features.length !== featureIds.length || features.some((feature) => feature.locked)) {
          return {}
        }

        return {
          pendingAdd: null,
          sketchEditSession: null,
          pendingMove: { mode: 'move', entityType: 'feature', entityIds: featureIds, fromPoint: null, toPoint: null, session: nextPlacementSession() },
          pendingTransform: null,
          pendingOffset: null,
          pendingShapeAction: null,
          selection: {
            ...s.selection,
            selectedFeatureId: featureId,
            selectedFeatureIds: featureIds,
            selectedNode: { type: 'feature', featureId },
            mode: 'feature',
            hoveredFeatureId: null,
            activeControl: null,
          },
        }
      }),

    startCopyFeature: (featureId, copyMode) =>
      set((s) => {
        const featureIds = s.selection.selectedFeatureIds.includes(featureId)
          ? s.selection.selectedFeatureIds
          : [featureId]
        const features = featureIds
          .map((id) => featureById(s.project, id))
          .filter((feature): feature is ResolvedSketchFeature => feature !== null)
        if (features.length !== featureIds.length) {
          return {}
        }

        return {
          pendingAdd: null,
          sketchEditSession: null,
          pendingMove: { mode: 'copy', entityType: 'feature', entityIds: featureIds, fromPoint: null, toPoint: null, session: nextPlacementSession(), copyMode },
          pendingTransform: null,
          pendingOffset: null,
          pendingShapeAction: null,
          selection: {
            ...s.selection,
            selectedFeatureId: featureId,
            selectedFeatureIds: featureIds,
            selectedNode: { type: 'feature', featureId },
            mode: 'feature',
            hoveredFeatureId: null,
            activeControl: null,
          },
        }
      }),

    startResizeFeature: (featureId) =>
      set((s) => {
        const featureIds = s.selection.selectedFeatureIds.includes(featureId)
          ? s.selection.selectedFeatureIds
          : [featureId]
        const features = featureIds
          .map((id) => featureById(s.project, id))
          .filter((feature): feature is ResolvedSketchFeature => feature !== null)
        if (features.length !== featureIds.length || features.some((feature) => feature.locked)) {
          return {}
        }
        // A rotary canned shape's size and orientation live in its parameters,
        // not in a 2D transform, so the action is refused here as well as in
        // the menu and the toolbar: no entry point can start a transform the
        // menu would not offer (issue #1112 rt7-f).
        if (cannedShapeTransformRefusal(features, 'resize')) {
          return {}
        }

        return {
          pendingAdd: null,
          pendingMove: null,
          pendingTransform: { mode: 'resize', entityType: 'feature', entityIds: featureIds, referenceStart: null, referenceEnd: null, keepOriginals: false, session: nextPlacementSession() },
          pendingOffset: null,
          pendingShapeAction: null,
          sketchEditSession: null,
          selection: {
            ...s.selection,
            selectedFeatureId: featureId,
            selectedFeatureIds: featureIds,
            selectedNode: { type: 'feature', featureId },
            mode: 'feature',
            hoveredFeatureId: null,
            activeControl: null,
          },
        }
      }),

    startRotateFeature: (featureId) =>
      set((s) => {
        const featureIds = s.selection.selectedFeatureIds.includes(featureId)
          ? s.selection.selectedFeatureIds
          : [featureId]
        const features = featureIds
          .map((id) => featureById(s.project, id))
          .filter((feature): feature is ResolvedSketchFeature => feature !== null)
        if (features.length !== featureIds.length || features.some((feature) => feature.locked)) {
          return {}
        }
        // A rotary canned shape's size and orientation live in its parameters,
        // not in a 2D transform, so the action is refused here as well as in
        // the menu and the toolbar: no entry point can start a transform the
        // menu would not offer (issue #1112 rt7-f).
        if (cannedShapeTransformRefusal(features, 'rotate')) {
          return {}
        }

        return {
          pendingAdd: null,
          pendingMove: null,
          pendingTransform: { mode: 'rotate', entityType: 'feature', entityIds: featureIds, referenceStart: null, referenceEnd: null, keepOriginals: false, session: nextPlacementSession() },
          pendingOffset: null,
          pendingShapeAction: null,
          sketchEditSession: null,
          selection: {
            ...s.selection,
            selectedFeatureId: featureId,
            selectedFeatureIds: featureIds,
            selectedNode: { type: 'feature', featureId },
            mode: 'feature',
            hoveredFeatureId: null,
            activeControl: null,
          },
        }
      }),

    startMirrorFeature: (featureId) =>
      set((s) => {
        const featureIds = s.selection.selectedFeatureIds.includes(featureId)
          ? s.selection.selectedFeatureIds
          : [featureId]
        const features = featureIds
          .map((id) => featureById(s.project, id))
          .filter((feature): feature is ResolvedSketchFeature => feature !== null)
        if (features.length !== featureIds.length || features.some((feature) => feature.locked)) {
          return {}
        }
        // A rotary canned shape's size and orientation live in its parameters,
        // not in a 2D transform, so the action is refused here as well as in
        // the menu and the toolbar: no entry point can start a transform the
        // menu would not offer (issue #1112 rt7-f).
        if (cannedShapeTransformRefusal(features, 'mirror')) {
          return {}
        }

        return {
          pendingAdd: null,
          pendingMove: null,
          pendingTransform: { mode: 'mirror', entityType: 'feature', entityIds: featureIds, referenceStart: null, referenceEnd: null, keepOriginals: false, session: nextPlacementSession() },
          pendingOffset: null,
          pendingShapeAction: null,
          sketchEditSession: null,
          selection: {
            ...s.selection,
            selectedFeatureId: featureId,
            selectedFeatureIds: featureIds,
            selectedNode: { type: 'feature', featureId },
            mode: 'feature',
            hoveredFeatureId: null,
            activeControl: null,
          },
        }
      }),

    startMoveBackdrop: () =>
      set((s) => {
        if (!s.project.backdrop) {
          return {}
        }

        return {
          pendingAdd: null,
          sketchEditSession: null,
          pendingMove: { mode: 'move', entityType: 'backdrop', entityIds: ['backdrop'], fromPoint: null, toPoint: null, session: nextPlacementSession() },
          pendingTransform: null,
          pendingOffset: null,
          pendingShapeAction: null,
          selection: {
            ...s.selection,
            selectedFeatureId: null,
            selectedFeatureIds: [],
            selectedNode: { type: 'backdrop' },
            mode: 'feature',
            hoveredFeatureId: null,
            activeControl: null,
          },
        }
      }),

    startResizeBackdrop: () =>
      set((s) => {
        if (!s.project.backdrop) {
          return {}
        }

        return {
          pendingAdd: null,
          pendingMove: null,
          pendingTransform: { mode: 'resize', entityType: 'backdrop', entityIds: [], referenceStart: null, referenceEnd: null, keepOriginals: false, session: nextPlacementSession() },
          pendingOffset: null,
          pendingShapeAction: null,
          sketchEditSession: null,
          selection: {
            ...s.selection,
            selectedFeatureId: null,
            selectedFeatureIds: [],
            selectedNode: { type: 'backdrop' },
            mode: 'feature',
            hoveredFeatureId: null,
            activeControl: null,
          },
        }
      }),

    startRotateBackdrop: () =>
      set((s) => {
        if (!s.project.backdrop) {
          return {}
        }

        return {
          pendingAdd: null,
          pendingMove: null,
          pendingTransform: { mode: 'rotate', entityType: 'backdrop', entityIds: [], referenceStart: null, referenceEnd: null, keepOriginals: false, session: nextPlacementSession() },
          pendingOffset: null,
          pendingShapeAction: null,
          sketchEditSession: null,
          selection: {
            ...s.selection,
            selectedFeatureId: null,
            selectedFeatureIds: [],
            selectedNode: { type: 'backdrop' },
            mode: 'feature',
            hoveredFeatureId: null,
            activeControl: null,
          },
        }
      }),

    // Issue #522: a selection that already qualifies has answered the panel's
    // only question, so join it outright. The panel still opens for everything
    // else — including a selection that only *partially* qualifies, where the
    // grouping below would quietly drop the members that don't fit.
    startJoinSelectedFeatures: () => {
      const state = get()
      // A union would freeze generated outlines and lose the parameters. The
      // panel would only be a dead end, so refuse the whole interactive start
      // here, exactly as `mergeSelectedFeatures` refuses the write (#1112 A2).
      if (resolveFeatureInstances(state.project, state.selection.selectedFeatureIds).some(isCannedFeature)) {
        return
      }
      if (selectionQualifiesForImmediateJoin(state.project, state.selection.selectedFeatureIds)) {
        set({ pendingAdd: null, sketchEditSession: null })
        // mergeSelectedFeatures returns [] *before* it touches state when the
        // union can't be rebuilt into a profile, so falling through to the
        // panel leaves the user with a live workflow rather than a dead click.
        if (get().mergeSelectedFeatures(false).length > 0) {
          return
        }
      }

      set((s) => {
        const allClosed = selectedClosedFeaturesFromIds(s.project, s.selection.selectedFeatureIds)
        const connectedGroup = largestConnectedOverlapGroup(allClosed)
        const featureIds = connectedGroup.map((feature) => feature.id)

        return {
          pendingAdd: null,
          pendingMove: null,
          pendingTransform: null,
          pendingOffset: null,
          pendingShapeAction: { kind: 'join', entityIds: featureIds, keepOriginals: false, session: nextPlacementSession() },
          sketchEditSession: null,
          selection: {
            ...s.selection,
            selectedFeatureId: featureIds.at(-1) ?? null,
            selectedFeatureIds: featureIds,
            selectedNode: featureIds.at(-1) ? { type: 'feature', featureId: featureIds.at(-1)! } : null,
            mode: 'feature',
            hoveredFeatureId: null,
            activeControl: null,
          },
        }
      })
    },

    // Issue #522: one selected feature is an unambiguous cutter, so open on
    // target selection rather than re-asking for the cutter. The cut itself is
    // never skipped — targets can't be inferred from the cutter's selection.
    startCutSelectedFeatures: () =>
      set((s) => {
        // A cut would freeze the cutter's generated outlines into a plain
        // result. Refuse the interactive start, like `cutSelectedFeatures`
        // refuses the direct write (#1112 A2).
        if (resolveFeatureInstances(s.project, s.selection.selectedFeatureIds).some(isCannedFeature)) {
          return {}
        }
        const cutterIds = s.selection.selectedFeatureIds
          .filter((id) => s.project.features.some((f) => f.id === id))
        const phase = selectionQualifiesAsCutCutter(s.project, cutterIds) ? 'targets' : 'cutters'

        return {
          pendingAdd: null,
          pendingMove: null,
          pendingTransform: null,
          pendingOffset: null,
          pendingShapeAction: { kind: 'cut', cutterIds, targetIds: [], phase, keepOriginals: false, session: nextPlacementSession() },
          sketchEditSession: null,
          selection: {
            ...s.selection,
            selectedFeatureId: cutterIds.at(-1) ?? null,
            selectedFeatureIds: cutterIds,
            selectedNode: cutterIds.at(-1) ? { type: 'feature', featureId: cutterIds.at(-1)! } : null,
            mode: 'feature',
            hoveredFeatureId: null,
            activeControl: null,
          },
        }
      }),

    startOffsetSelectedFeatures: () =>
      set((s) => {
        const featureIds = s.selection.selectedFeatureIds
        const features = selectedClosedFeaturesFromIds(s.project, featureIds)
        // An offset would freeze generated outlines into a plain shape. The
        // direct action refuses the same selection (#1112 A2).
        if (features.length === 0 || features.some((feature) => (
          feature.locked || feature.kind === 'text' || isCannedFeature(feature)
        ))) {
          return {}
        }

        return {
          pendingAdd: null,
          pendingMove: null,
          pendingTransform: null,
          pendingShapeAction: null,
          pendingOffset: { entityIds: featureIds, session: nextPlacementSession() },
          sketchEditSession: null,
          selection: {
            ...s.selection,
            selectedFeatureId: featureIds.at(-1) ?? null,
            selectedFeatureIds: featureIds,
            selectedNode: featureIds.at(-1) ? { type: 'feature', featureId: featureIds.at(-1)! } : null,
            mode: 'feature',
            hoveredFeatureId: null,
            activeControl: null,
          },
        }
      }),

    startMoveClamp: (clampId) =>
      set((s) => {
        if (!clampById(s.project, clampId)) {
          return {}
        }

        return {
          pendingAdd: null,
          sketchEditSession: null,
          pendingMove: { mode: 'move', entityType: 'clamp', entityIds: [clampId], fromPoint: null, toPoint: null, session: nextPlacementSession() },
          pendingTransform: null,
          pendingOffset: null,
          selection: {
            ...s.selection,
            selectedFeatureId: null,
            selectedFeatureIds: [],
            selectedTabIds: [],
            selectedClampIds: [clampId],
            selectedNode: { type: 'clamp', clampId },
            mode: 'feature',
            hoveredFeatureId: null,
            activeControl: null,
          },
        }
      }),

    startCopyClamp: (clampId) =>
      set((s) => {
        if (!clampById(s.project, clampId)) {
          return {}
        }

        return {
          pendingAdd: null,
          sketchEditSession: null,
          pendingMove: { mode: 'copy', entityType: 'clamp', entityIds: [clampId], fromPoint: null, toPoint: null, session: nextPlacementSession() },
          pendingTransform: null,
          pendingOffset: null,
          selection: {
            ...s.selection,
            selectedFeatureId: null,
            selectedFeatureIds: [],
            selectedTabIds: [],
            selectedClampIds: [clampId],
            selectedNode: { type: 'clamp', clampId },
            mode: 'feature',
            hoveredFeatureId: null,
            activeControl: null,
          },
        }
      }),

    startMoveTab: (tabId) =>
      set((s) => {
        if (!tabById(s.project, tabId)) {
          return {}
        }

        return {
          pendingAdd: null,
          sketchEditSession: null,
          pendingMove: { mode: 'move', entityType: 'tab', entityIds: [tabId], fromPoint: null, toPoint: null, session: nextPlacementSession() },
          pendingTransform: null,
          pendingOffset: null,
          selection: {
            ...s.selection,
            selectedFeatureId: null,
            selectedFeatureIds: [],
            selectedTabIds: [tabId],
            selectedClampIds: [],
            selectedNode: { type: 'tab', tabId },
            mode: 'feature',
            hoveredFeatureId: null,
            activeControl: null,
          },
        }
      }),

    startCopyTab: (tabId) =>
      set((s) => {
        if (!tabById(s.project, tabId)) {
          return {}
        }

        return {
          pendingAdd: null,
          sketchEditSession: null,
          pendingMove: { mode: 'copy', entityType: 'tab', entityIds: [tabId], fromPoint: null, toPoint: null, session: nextPlacementSession() },
          pendingTransform: null,
          pendingOffset: null,
          selection: {
            ...s.selection,
            selectedFeatureId: null,
            selectedFeatureIds: [],
            selectedTabIds: [tabId],
            selectedClampIds: [],
            selectedNode: { type: 'tab', tabId },
            mode: 'feature',
            hoveredFeatureId: null,
            activeControl: null,
          },
        }
      }),

    cancelPendingMove: () => set({ pendingMove: null }),

    cancelPendingTransform: () => set({ pendingTransform: null }),

    setPendingTransformKeepOriginals: (keepOriginals) =>
      set((s) => ({
        pendingTransform: s.pendingTransform ? { ...s.pendingTransform, keepOriginals } : null,
      })),

    cancelPendingShapeAction: () => set({ pendingShapeAction: null }),

    confirmCutCutters: () =>
      set((s) => {
        if (!s.pendingShapeAction || s.pendingShapeAction.kind !== 'cut' || s.pendingShapeAction.cutterIds.length === 0) {
          return {}
        }
        return {
          pendingShapeAction: { ...s.pendingShapeAction, phase: 'targets' },
        }
      }),

    setPendingShapeActionKeepOriginals: (keepOriginals) =>
      set((s) => ({
        pendingShapeAction: s.pendingShapeAction ? { ...s.pendingShapeAction, keepOriginals } : null,
      })),

    cancelPendingOffset: () => set({ pendingOffset: null }),

    setPendingMoveFrom: (point) =>
      set((s) => ({
        pendingMove: s.pendingMove ? { ...s.pendingMove, fromPoint: point } : null,
      })),

    setPendingMoveTo: (point) =>
      set((s) => ({
        pendingMove: s.pendingMove ? { ...s.pendingMove, toPoint: point } : null,
      })),

    setPendingTransformReferenceStart: (point) =>
      set((s) => ({
        pendingTransform: s.pendingTransform ? { ...s.pendingTransform, referenceStart: point } : null,
      })),

    setPendingTransformReferenceEnd: (point) =>
      set((s) => ({
        pendingTransform: s.pendingTransform ? { ...s.pendingTransform, referenceEnd: point } : null,
      })),
  }
}
