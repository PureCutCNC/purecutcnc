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

import { columnAt } from '../../engine/shapedStock'

import type { StateCreator } from 'zustand'
import { convertLength } from '../../utils/units'
import type { Clamp, Segment, SketchFeature, Tab } from '../../types/project'
import { cloneProject, syncFeatureTreeProject } from '../helpers/normalize'
import { nextPlacementSession, nextUniqueGeneratedId } from '../helpers/ids'
import { createDefinitionForFeature, createFeatureInstance } from '../helpers/featureDefinitions'
import { buildShapeFeature } from '../helpers/buildShapeFeature'
import { createTextFeatureAt } from '../helpers/naming'
import { isConstruction } from '../helpers/featureRoles'
import { inferLineTopZFromEnclosingFeature } from '../helpers/manualFeatureOperation'
import {
  activeFace, activeSetup,
  aroundSketchAuthoringAvailable,
  aroundSketchAuthoringRefused,
  aroundSheetTargetRefused,
  aroundUnavailableReason,
  faceArtworkTransform,
  newFeatureSpan,
} from '../helpers/activeFace'
import { bandFrame } from '../../engine/zBands'
import { resolvedProjectFeatures, resolveFeatureInstance } from '../helpers/resolveFeatures'
import { clonePoint } from '../../geometry/profile'
import { pointsEqual } from '../helpers/geometry'
import {
  appendSplineDraftSegment,
  buildArcSegmentFromThreePoints,
  cloneSegment,
  resolveCompositeDraftSegments,
  resolveOpenCompositeDraftSegments,
} from '../helpers/profileEdit'
import type { CompositeSegmentMode, PendingAddTool, ProjectStore } from '../types'
import {
  defaultGearCreationParams,
  normalizeGearCreationParams,
} from '../../sketch/gearProfile'

export type PendingAddSlice = Pick<
  ProjectStore,
  | 'pendingAdd'
  | 'startAddClampPlacement'
  | 'startAddTabPlacement'
  | 'startAddRectPlacement'
  | 'startAddCirclePlacement'
  | 'startAddEllipsePlacement'
  | 'startAddPolygonPlacement'
  | 'startAddSplinePlacement'
  | 'startAddCompositePlacement'
  | 'startAddTextPlacement'
  | 'startAddSlotPlacement'
  | 'startAddNgonPlacement'
  | 'startAddGearPlacement'
  | 'startAddRoundRectPlacement'
  | 'startAddChamferRectPlacement'
  | 'beginCannedShapeEdit'
  | 'startAddRotarySolidPlacement'
  | 'startAddRotaryPatternPlacement'
  | 'cancelPendingAdd'
  | 'setPendingAddAnchor'
  | 'placePendingAddAt'
  | 'placePendingTextAt'
  | 'addPendingPolygonPoint'
  | 'undoPendingPolygonPoint'
  | 'completePendingPolygon'
  | 'completePendingOpenPath'
  | 'setPendingCompositeMode'
  | 'addPendingCompositePoint'
  | 'undoPendingCompositeStep'
  | 'closePendingCompositeDraft'
  | 'completePendingComposite'
  | 'completePendingOpenComposite'
  | 'setPendingNgonSides'
  | 'setPendingGearParams'
  | 'setPendingGearRadiusAt'
  | 'completePendingGear'
  | 'setPendingRectCorner'
  | 'placePendingSlotAt'
  | 'placePendingNgonAt'
>

function resetFeaturePlacementSelection(selection: ProjectStore['selection']): ProjectStore['selection'] {
  return {
    ...selection,
    mode: 'feature',
    hoveredFeatureId: null,
    activeControl: null,
  }
}

/**
 * True when arming a drawing tool must be refused: the workspace is on a
 * square blank's Around sheet, which is round-only for hand-drawn geometry
 * (issue #1016 C2-U1). Clamps stay allowed (they are workholding, not sheet
 * geometry) and the tab tool keeps its own Around refusal. A region or a
 * construction line draws there — it never cuts the sheet, and a region is how
 * a rotary operation is limited to part of it (issue #1112 decision 17) — so
 * the answer follows the active creation target.
 */
function refusesSquareAroundSketch(state: Pick<ProjectStore, 'project' | 'creationTarget'>): boolean {
  return aroundSheetTargetRefused(state.project, activeFace(state.project), state.creationTarget)
}

/**
 * True when a text run must be refused: the workspace is on a square blank's
 * Around sheet. Text is the one creation tool that does not author the selected
 * creation target — {@link createTextFeatureAt} stamps the run's own operation
 * (`add`/`subtract`) on it, so a placed run always cuts the sheet — and the
 * placement writes its row directly instead of going through `addFeature`,
 * whose operation guard would otherwise catch it. Judging it by the creation
 * target therefore let a region or construction target arm the tool and place a
 * cutting run on the sheet (rt2-c review finding 1), so text keeps the sheet
 * rule itself: {@link aroundSketchAuthoringRefused}, at arming and completion.
 */
function refusesSquareAroundText(state: Pick<ProjectStore, 'project'>): boolean {
  return aroundSketchAuthoringRefused(state.project, activeFace(state.project))
}

function rearmPendingAdd(current: PendingAddTool): PendingAddTool {
  const session = nextPlacementSession()
  switch (current.shape) {
    case 'rect':
    case 'circle':
    case 'ellipse':
    case 'tab':
    case 'clamp':
      return { shape: current.shape, anchor: null, session }
    case 'roundrect':
      return { shape: 'roundrect', anchor: null, corner: current.corner, session }
    case 'chamferrect':
      return { shape: 'chamferrect', anchor: null, corner: current.corner, session }
    case 'polygon':
    case 'spline':
      return { shape: current.shape, points: [], session }
    case 'slot':
      return { shape: 'slot', points: [], session }
    case 'ngon':
      return { shape: 'ngon', anchor: null, sides: current.sides, session }
    case 'gear':
      return { shape: 'gear', anchor: null, outsideRadius: null, params: current.params, session }
    case 'composite':
      return { shape: 'composite', start: null, lastPoint: null, segments: [], currentMode: current.currentMode, pendingArcEnd: null, closed: false, session }
    case 'text':
      return { shape: 'text', config: current.config, session }
    case 'canned-edit':
      return { shape: 'canned-edit', featureId: current.featureId, session }
    case 'rotary-solid':
      return { shape: 'rotary-solid', kind: current.kind, session }
    case 'rotary-pattern':
      return { shape: 'rotary-pattern', kind: current.kind, session }
    case 'origin':
      return { shape: 'origin', session }
  }
}

export function createPendingAddSlice(
  set: Parameters<StateCreator<ProjectStore>>[0],
  get: Parameters<StateCreator<ProjectStore>>[1],
): PendingAddSlice {
  return {
    pendingAdd: null,

    startAddRectPlacement: () =>
      set((s) => refusesSquareAroundSketch(s) ? {} : ({
        pendingAdd: { shape: 'rect', anchor: null, session: nextPlacementSession() },
        pendingMove: null,
        pendingTransform: null,
        pendingOffset: null,
        sketchEditSession: null,
        selection: resetFeaturePlacementSelection(s.selection),
      })),

    startAddTabPlacement: () =>
      set((s) => activeFace(s.project) === 'around' ? {} : ({
        pendingAdd: { shape: 'tab', anchor: null, session: nextPlacementSession() },
        pendingMove: null,
        pendingTransform: null,
        pendingOffset: null,
        sketchEditSession: null,
        selection: {
          ...resetFeaturePlacementSelection(s.selection),
          selectedFeatureId: null,
          selectedFeatureIds: [],
          selectedTabIds: [],
          selectedClampIds: [],
          selectedNode: { type: 'tabs_root' },
        },
      })),

    startAddClampPlacement: () =>
      set((s) => ({
        pendingAdd: { shape: 'clamp', anchor: null, session: nextPlacementSession() },
        pendingMove: null,
        pendingTransform: null,
        pendingOffset: null,
        sketchEditSession: null,
        selection: {
          ...resetFeaturePlacementSelection(s.selection),
          selectedFeatureId: null,
          selectedFeatureIds: [],
          selectedTabIds: [],
          selectedClampIds: [],
          selectedNode: { type: 'clamps_root' },
        },
      })),

    startAddCirclePlacement: () =>
      set((s) => refusesSquareAroundSketch(s) ? {} : ({
        pendingAdd: { shape: 'circle', anchor: null, session: nextPlacementSession() },
        pendingMove: null,
        pendingTransform: null,
        pendingOffset: null,
        sketchEditSession: null,
        selection: resetFeaturePlacementSelection(s.selection),
      })),

    startAddEllipsePlacement: () =>
      set((s) => refusesSquareAroundSketch(s) ? {} : ({
        pendingAdd: { shape: 'ellipse', anchor: null, session: nextPlacementSession() },
        pendingMove: null,
        pendingTransform: null,
        pendingOffset: null,
        sketchEditSession: null,
        selection: resetFeaturePlacementSelection(s.selection),
      })),

    startAddPolygonPlacement: () =>
      set((s) => refusesSquareAroundSketch(s) ? {} : ({
        pendingAdd: { shape: 'polygon', points: [], session: nextPlacementSession() },
        pendingMove: null,
        pendingTransform: null,
        pendingOffset: null,
        sketchEditSession: null,
        selection: resetFeaturePlacementSelection(s.selection),
      })),

    startAddSplinePlacement: () =>
      set((s) => refusesSquareAroundSketch(s) ? {} : ({
        pendingAdd: { shape: 'spline', points: [], session: nextPlacementSession() },
        pendingMove: null,
        pendingTransform: null,
        pendingOffset: null,
        sketchEditSession: null,
        selection: resetFeaturePlacementSelection(s.selection),
      })),

    startAddCompositePlacement: () =>
      set((s) => refusesSquareAroundSketch(s) ? {} : ({
        pendingAdd: {
          shape: 'composite',
          start: null,
          lastPoint: null,
          segments: [],
          currentMode: 'line',
          pendingArcEnd: null,
          closed: false,
          session: nextPlacementSession(),
        },
        pendingMove: null,
        pendingTransform: null,
        pendingOffset: null,
        sketchEditSession: null,
        selection: resetFeaturePlacementSelection(s.selection),
      })),

    startAddTextPlacement: (config) =>
      set((s) => refusesSquareAroundText(s) ? {} : ({
        pendingAdd: { shape: 'text', config, session: nextPlacementSession() },
        pendingMove: null,
        pendingTransform: null,
        pendingOffset: null,
        sketchEditSession: null,
        selection: resetFeaturePlacementSelection(s.selection),
      })),

    startAddSlotPlacement: () =>
      set((s) => refusesSquareAroundSketch(s) ? {} : ({
        pendingAdd: { shape: 'slot', points: [], session: nextPlacementSession() },
        pendingMove: null,
        pendingTransform: null,
        pendingOffset: null,
        sketchEditSession: null,
        selection: resetFeaturePlacementSelection(s.selection),
      })),

    startAddNgonPlacement: () =>
      set((s) => refusesSquareAroundSketch(s) ? {} : ({
        pendingAdd: { shape: 'ngon', anchor: null, sides: 6, session: nextPlacementSession() },
        pendingMove: null,
        pendingTransform: null,
        pendingOffset: null,
        sketchEditSession: null,
        selection: resetFeaturePlacementSelection(s.selection),
      })),

    startAddGearPlacement: () =>
      set((s) => refusesSquareAroundSketch(s) ? {} : ({
        pendingAdd: {
          shape: 'gear',
          anchor: null,
          outsideRadius: null,
          params: defaultGearCreationParams(s.project.meta.units === 'mm' ? 20 : 1),
          session: nextPlacementSession(),
        },
        pendingMove: null,
        pendingTransform: null,
        pendingOffset: null,
        sketchEditSession: null,
        selection: resetFeaturePlacementSelection(s.selection),
      })),

    startAddRoundRectPlacement: () =>
      set((s) => refusesSquareAroundSketch(s) ? {} : ({
        pendingAdd: { shape: 'roundrect', anchor: null, corner: s.project.meta.units === 'mm' ? 5 : 0.2, session: nextPlacementSession() },
        pendingMove: null,
        pendingTransform: null,
        pendingOffset: null,
        sketchEditSession: null,
        selection: resetFeaturePlacementSelection(s.selection),
      })),

    startAddChamferRectPlacement: () =>
      set((s) => refusesSquareAroundSketch(s) ? {} : ({
        pendingAdd: { shape: 'chamferrect', anchor: null, corner: s.project.meta.units === 'mm' ? 5 : 0.2, session: nextPlacementSession() },
        pendingMove: null,
        pendingTransform: null,
        pendingOffset: null,
        sketchEditSession: null,
        selection: resetFeaturePlacementSelection(s.selection),
      })),

    /**
     * Reopen an existing canned shape in the canvas creation side panel. The
     * panel reads the stored parameters itself, so this only arms the pending
     * session and selects the row; Apply is a single `updateFeature` write.
     */
    beginCannedShapeEdit: (featureId) =>
      set((s) => {
        const feature = resolveFeatureInstance(s.project, featureId)
        if (!feature?.canned) return {}
        return {
          pendingAdd: { shape: 'canned-edit', featureId, session: nextPlacementSession() },
          pendingMove: null,
          pendingTransform: null,
          pendingOffset: null,
          pendingShapeAction: null,
          pendingFeatureDistribution: null,
          pendingTextLayout: null,
          sketchEditSession: null,
          selection: {
            ...resetFeaturePlacementSelection(s.selection),
            selectedFeatureId: featureId,
            selectedFeatureIds: [featureId],
            selectedNode: { type: 'feature', featureId },
            mode: 'feature',
          },
        }
      }),

    /**
     * Open the Turn/Polygon creation panel (issue #1112 rt2-b). The two canned
     * models belong to the bar, not to a face, so the panel is offered on every
     * face of a bar-stock rotary project — the model made from Top or Bottom is
     * the same model and lands in the same feature-tree place as one made on
     * Around (item 20). A block is still refused: there is no bar to turn.
     */
    startAddRotarySolidPlacement: (kind) =>
      set((s) => aroundUnavailableReason(s.project) !== null ? {} : ({
        pendingAdd: { shape: 'rotary-solid', kind, session: nextPlacementSession() },
        pendingMove: null,
        pendingTransform: null,
        pendingOffset: null,
        pendingShapeAction: null,
        pendingFeatureDistribution: null,
        pendingTextLayout: null,
        sketchEditSession: null,
        selection: resetFeaturePlacementSelection(s.selection),
      })),

    /**
     * Open the Thread/Flutes creation panel. These are unrolled-sheet geometry,
     * so they keep the round-bar Around rule the dialog had: on any other face
     * or a square blank the entry is absent and this arms nothing.
     */
    startAddRotaryPatternPlacement: (kind) =>
      set((s) => (activeFace(s.project) !== 'around' || !aroundSketchAuthoringAvailable(s.project)) ? {} : ({
        pendingAdd: { shape: 'rotary-pattern', kind, session: nextPlacementSession() },
        pendingMove: null,
        pendingTransform: null,
        pendingOffset: null,
        pendingShapeAction: null,
        pendingFeatureDistribution: null,
        pendingTextLayout: null,
        sketchEditSession: null,
        selection: resetFeaturePlacementSelection(s.selection),
      })),

    cancelPendingAdd: () => set({ pendingAdd: null }),

    setPendingAddAnchor: (point) =>
      set((s) => ({
        pendingAdd:
          s.pendingAdd && 'anchor' in s.pendingAdd
            ? { ...s.pendingAdd, anchor: point }
            : s.pendingAdd,
      })),

    placePendingAddAt: (point) => {
      const state = get()
      if (!state.pendingAdd || !('anchor' in state.pendingAdd) || !state.pendingAdd.anchor) return

      const anchor = state.pendingAdd.anchor
      const depth = Math.min(state.project.stock.thickness, 10)
      const minSize = convertLength(0.01, 'mm', state.project.meta.units)

      if (state.pendingAdd.shape === 'rect' || state.pendingAdd.shape === 'tab' || state.pendingAdd.shape === 'clamp'
        || state.pendingAdd.shape === 'roundrect' || state.pendingAdd.shape === 'chamferrect') {
        const x1 = anchor.x
        const y1 = anchor.y
        const x2 = point.x
        const y2 = point.y
        const x = Math.min(x1, x2)
        const y = Math.min(y1, y2)
        const width = Math.max(Math.abs(x2 - x1), minSize)
        const height = Math.max(Math.abs(y2 - y1), minSize)

        if (state.pendingAdd.shape === 'tab') {
          if (activeFace(state.project) === 'around') return
          const id = nextUniqueGeneratedId(state.project, 'tb')
          const { low, height: blankHeight } = bandFrame(state.project, activeSetup(state.project))
          const column = state.project.stock.shaped
            ? columnAt(state.project.stock, { x: x + width / 2, y: y + height / 2 }) : null
          const floor = column ? Math.max(low, column.low) : low
          const ceiling = column ? Math.min(low + blankHeight, column.high) : low + blankHeight
          // An unsupported manual placement remains editable for correction.
          const base = ceiling > floor ? floor : low
          const tabEntry: Tab = {
            id,
            name: `Tab ${state.project.tabs.length + 1}`,
            x,
            y,
            w: width,
            h: height,
            z_bottom: base,
            z_top: base + Math.min(
              Math.max(convertLength(3, 'mm', state.project.meta.units), minSize),
              ceiling > floor ? ceiling - floor : blankHeight,
            ),
            visible: true,
            shape: 'rect',
          }

          set((s) => ({
            project: {
              ...s.project,
              tabs: [...s.project.tabs, tabEntry],
              meta: { ...s.project.meta, modified: new Date().toISOString() },
            },
            pendingAdd: rearmPendingAdd(state.pendingAdd!),
            selection: {
              ...s.selection,
              selectedFeatureId: null,
              selectedFeatureIds: [],
              selectedTabIds: [id],
              selectedClampIds: [],
              selectedNode: { type: 'tab', tabId: id },
              mode: 'feature',
              activeControl: null,
            },
            history: {
              past: [...s.history.past, cloneProject(s.project)].slice(-100),
              future: [],
              transactionStart: null,
            },
          }))
          return
        }

        if (state.pendingAdd.shape === 'clamp') {
          const id = nextUniqueGeneratedId(state.project, 'cl')
          const clampEntry: Clamp = {
            id,
            name: `Clamp ${state.project.clamps.length + 1}`,
            type: 'step_clamp',
            x,
            y,
            w: width,
            h: height,
            height: Math.min(
              Math.max(convertLength(8, 'mm', state.project.meta.units), minSize),
              state.project.stock.thickness,
            ),
            visible: true,
          }

          set((s) => ({
            project: {
              ...s.project,
              clamps: [...s.project.clamps, clampEntry],
              meta: { ...s.project.meta, modified: new Date().toISOString() },
            },
            pendingAdd: rearmPendingAdd(state.pendingAdd!),
            selection: {
              ...s.selection,
              selectedFeatureId: null,
              selectedFeatureIds: [],
              selectedTabIds: [],
              selectedClampIds: [id],
              selectedNode: { type: 'clamp', clampId: id },
              mode: 'feature',
              activeControl: null,
            },
            history: {
              past: [...s.history.past, cloneProject(s.project)].slice(-100),
              future: [],
              transactionStart: null,
            },
          }))
          return
        }

        if (state.pendingAdd.shape === 'roundrect') {
          state.addRoundRectFeature(`Rounded rect ${state.project.features.length + 1}`, x, y, width, height, ('corner' in state.pendingAdd ? state.pendingAdd.corner : 0), depth)
        } else if (state.pendingAdd.shape === 'chamferrect') {
          state.addChamferRectFeature(`Chamfered rect ${state.project.features.length + 1}`, x, y, width, height, ('corner' in state.pendingAdd ? state.pendingAdd.corner : 0), depth)
        } else {
          state.addRectFeature(`Rect ${state.project.features.length + 1}`, x, y, width, height, depth)
        }
      } else if (state.pendingAdd.shape === 'ellipse') {
        const rx = Math.max(minSize, Math.abs(point.x - anchor.x))
        const ry = Math.max(minSize, Math.abs(point.y - anchor.y))
        state.addEllipseFeature(`Ellipse ${state.project.features.length + 1}`, anchor.x, anchor.y, rx, ry, depth)
      } else {
        const radius = Math.max(minSize, Math.hypot(point.x - anchor.x, point.y - anchor.y))
        state.addCircleFeature(`Circle ${state.project.features.length + 1}`, anchor.x, anchor.y, radius, depth)
      }

      set({ pendingAdd: rearmPendingAdd(state.pendingAdd) })
    },

    placePendingTextAt: (point) => {
      const state = get()
      if (state.pendingAdd?.shape !== 'text') {
        return []
      }
      // A run started on a round bar and completed after the blank became
      // square is refused here, before any project, history or selection write.
      // The run's own operation cuts the sheet whatever target is selected, so
      // this is the sheet rule and not the creation-target one.
      if (refusesSquareAroundText(state)) {
        return []
      }

      const baseFeature = createTextFeatureAt(state.project, state.pendingAdd.config, point)
      if (!baseFeature) {
        return []
      }

      // Mint a FeatureDefinition so the text feature is a proper reference
      // instance (definitionId + identity transform), like every other
      // creation path. Without this, reference copies point at a missing
      // definition and become un-resolvable / un-selectable (issue #228).
      const minted = createDefinitionForFeature(state.project, baseFeature)
      // On Bottom the run is drawn on the turned-over stock: it belongs to
      // that face and is mirrored once so it reads correctly from below (#945).
      const createdFeature = createFeatureInstance(
        { ...baseFeature, authoringFace: activeFace(state.project) },
        minted.definitionId,
        faceArtworkTransform(state.project, point) ?? undefined,
      )

      set((s) => {
        const nextProject = syncFeatureTreeProject({
          ...s.project,
          features: [...s.project.features, createdFeature],
          featureDefinitions: { ...s.project.featureDefinitions, [minted.definitionId]: minted.definition },
          featureTree: [...s.project.featureTree, { type: 'feature', featureId: createdFeature.id }],
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        })
        const createdIds = [createdFeature.id]
        const primaryId = createdFeature.id
        return {
          project: nextProject,
          pendingAdd: rearmPendingAdd(state.pendingAdd!),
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

      return [createdFeature.id]
    },

    addPendingPolygonPoint: (point) =>
      set((s) => ({
        pendingAdd:
          s.pendingAdd && 'points' in s.pendingAdd
            ? { ...s.pendingAdd, points: [...s.pendingAdd.points, point] }
            : s.pendingAdd,
      })),

    undoPendingPolygonPoint: () =>
      set((s) => {
        if (!s.pendingAdd || !('points' in s.pendingAdd)) {
          return {}
        }
        return {
          pendingAdd: {
            ...s.pendingAdd,
            points: s.pendingAdd.points.slice(0, -1),
          },
        }
      }),

    completePendingPolygon: () => {
      const state = get()
      if (!state.pendingAdd || !('points' in state.pendingAdd) || state.pendingAdd.points.length < 3) return
      if (refusesSquareAroundSketch(state)) return

      const depth = Math.min(state.project.stock.thickness, 10)
      if (state.pendingAdd.shape === 'spline') {
        state.addSplineFeature(
          `Spline ${state.project.features.length + 1}`,
          state.pendingAdd.points,
          depth,
        )
      } else {
        state.addPolygonFeature(
          `Polygon ${state.project.features.length + 1}`,
          state.pendingAdd.points,
          depth,
        )
      }
      set({ pendingAdd: rearmPendingAdd(state.pendingAdd) })
    },

    completePendingOpenPath: () => {
      const state = get()
      if (!state.pendingAdd || !('points' in state.pendingAdd)) return
      if (state.creationTarget === 'region') return
      if (refusesSquareAroundSketch(state)) return

      const depth = Math.min(state.project.stock.thickness, 10)
      const openPathOperation = state.creationTarget === 'construction' ? 'construction' as const : 'line' as const
      // A Line engraves on its enclosing solid's surface (pocket floor or
      // add top); inherit that Z so Follow Line doesn't carve in the air
      // inside a pocket. Construction paths keep the stock-derived default.
      // The inference runs on the actual committed profile (spline-segment
      // or line-segment) so containment is computed against the real curve.
      if (state.pendingAdd.shape === 'spline') {
        if (state.pendingAdd.points.length < 2) return
        const id = nextUniqueGeneratedId(state.project, 'f')
        const points = state.pendingAdd.points
        let segments: Segment[] = []
        for (let index = 1; index < points.length; index += 1) {
          segments = appendSplineDraftSegment(points[0], segments, points[index])
        }
        const profile = {
          start: points[0],
          segments,
          closed: false,
        }
        const lineTopZ = openPathOperation === 'line'
          ? inferLineTopZFromEnclosingFeature(state.project, profile, depth)
          : depth

        const feature: SketchFeature = {
          id,
          name: openPathOperation === 'construction'
            ? `Construction ${resolvedProjectFeatures(state.project).filter(isConstruction).length + 1}`
            : `Spline ${state.project.features.length + 1}`,
          kind: 'spline',
          folderId: null,
          sketch: {
            profile,
            origin: { x: 0, y: 0 },
            orientationAngle: 90,
            dimensions: [],
            constraints: [],
          },
          operation: openPathOperation,
          ...newFeatureSpan(state.project, lineTopZ),
          visible: true,
          locked: false,
        }
        state.addFeature(feature)
      } else {
        if (state.pendingAdd.points.length < 2) return
        const id = nextUniqueGeneratedId(state.project, 'f')
        const start = state.pendingAdd.points[0]
        const segments = state.pendingAdd.points.slice(1).map((point) => ({
          type: 'line' as const,
          to: point,
        }))
        const profile = {
          start,
          segments,
          closed: false,
        }
        const lineTopZ = openPathOperation === 'line'
          ? inferLineTopZFromEnclosingFeature(state.project, profile, depth)
          : depth
        const feature: SketchFeature = {
          id,
          name: openPathOperation === 'construction'
            ? `Construction ${resolvedProjectFeatures(state.project).filter(isConstruction).length + 1}`
            : `Polyline ${state.project.features.length + 1}`,
          kind: 'polygon',
          folderId: null,
          sketch: {
            profile,
            origin: { x: 0, y: 0 },
            orientationAngle: 90,
            dimensions: [],
            constraints: [],
          },
          operation: openPathOperation,
          ...newFeatureSpan(state.project, lineTopZ),
          visible: true,
          locked: false,
        }
        state.addFeature(feature)
      }
      set({ pendingAdd: rearmPendingAdd(state.pendingAdd) })
    },

    setPendingCompositeMode: (mode: CompositeSegmentMode) =>
      set((s) => ({
        pendingAdd:
          s.pendingAdd?.shape === 'composite'
            ? {
                ...s.pendingAdd,
                currentMode: mode,
                pendingArcEnd: mode === 'arc' ? s.pendingAdd.pendingArcEnd : null,
              }
            : s.pendingAdd,
      })),

    addPendingCompositePoint: (point) =>
      set((s) => {
        if (s.pendingAdd?.shape !== 'composite' || s.pendingAdd.closed) {
          return {}
        }

        if (!s.pendingAdd.start) {
          return {
            pendingAdd: {
              ...s.pendingAdd,
              start: point,
              lastPoint: point,
              pendingArcEnd: null,
            },
          }
        }

        if (!s.pendingAdd.lastPoint) {
          return {
            pendingAdd: {
              ...s.pendingAdd,
              lastPoint: point,
            },
          }
        }

        if (s.pendingAdd.currentMode === 'arc') {
          if (!s.pendingAdd.pendingArcEnd) {
            if (pointsEqual(point, s.pendingAdd.lastPoint)) {
              return {}
            }
            return {
              pendingAdd: {
                ...s.pendingAdd,
                pendingArcEnd: point,
              },
            }
          }

          const arcSegment = buildArcSegmentFromThreePoints(
            s.pendingAdd.lastPoint,
            s.pendingAdd.pendingArcEnd,
            point,
          )
          if (!arcSegment) {
            return {}
          }

          return {
            pendingAdd: {
              ...s.pendingAdd,
              segments: [...s.pendingAdd.segments, arcSegment],
              lastPoint: s.pendingAdd.pendingArcEnd,
              pendingArcEnd: null,
              closed: pointsEqual(s.pendingAdd.pendingArcEnd, s.pendingAdd.start),
            },
          }
        }

        if (pointsEqual(point, s.pendingAdd.lastPoint)) {
          return {}
        }

        return {
          pendingAdd: {
            ...s.pendingAdd,
            segments:
              s.pendingAdd.currentMode === 'spline'
                ? appendSplineDraftSegment(s.pendingAdd.start, s.pendingAdd.segments, point)
                : [...s.pendingAdd.segments, { type: 'line', to: point }],
            lastPoint: point,
          },
        }
      }),

    undoPendingCompositeStep: () =>
      set((s) => {
        if (s.pendingAdd?.shape !== 'composite') {
          return {}
        }

        if (s.pendingAdd.pendingArcEnd) {
          return {
            pendingAdd: {
              ...s.pendingAdd,
              pendingArcEnd: null,
            },
          }
        }

        if (s.pendingAdd.segments.length === 0) {
          return {
            pendingAdd: {
              ...s.pendingAdd,
              start: null,
              lastPoint: null,
              closed: false,
            },
          }
        }

        const nextSegments = s.pendingAdd.segments.slice(0, -1)
        const previousPoint =
          nextSegments.length > 0
            ? nextSegments[nextSegments.length - 1].to
            : s.pendingAdd.start

        return {
          pendingAdd: {
            ...s.pendingAdd,
            segments: nextSegments,
            lastPoint: previousPoint ? clonePoint(previousPoint) : null,
            pendingArcEnd: null,
            closed: false,
          },
        }
      }),

    closePendingCompositeDraft: () =>
      set((s) => {
        if (s.pendingAdd?.shape !== 'composite' || !s.pendingAdd.start || !s.pendingAdd.lastPoint) {
          return {}
        }
        const closedSegments = resolveCompositeDraftSegments(s.pendingAdd)
        if (!closedSegments) {
          return {}
        }

        return {
          pendingAdd: {
            ...s.pendingAdd,
            segments: closedSegments,
            lastPoint: clonePoint(s.pendingAdd.start),
            pendingArcEnd: null,
            closed: true,
          },
        }
      }),

    completePendingComposite: () => {
      const state = get()
      if (state.pendingAdd?.shape !== 'composite' || !state.pendingAdd.start) {
        return
      }
      if (refusesSquareAroundSketch(state)) return

      const closedSegments = resolveCompositeDraftSegments(state.pendingAdd)
      if (!closedSegments) {
        return
      }

      const depth = Math.min(state.project.stock.thickness, 10)
      const feature = buildShapeFeature(
        state.project,
        state.creationTarget,
        'composite',
        {
          start: clonePoint(state.pendingAdd.start),
          segments: closedSegments.map(cloneSegment),
          closed: true,
        },
        `Composite ${state.project.features.length + 1}`,
        depth,
      )

      state.addFeature(feature)
      set({ pendingAdd: rearmPendingAdd(state.pendingAdd) })
    },

    completePendingOpenComposite: () => {
      const state = get()
      if (state.pendingAdd?.shape !== 'composite' || !state.pendingAdd.start) {
        return
      }
      if (state.creationTarget === 'region') return
      if (refusesSquareAroundSketch(state)) return

      const openSegments = resolveOpenCompositeDraftSegments(state.pendingAdd)
      if (!openSegments) {
        return
      }

      const depth = Math.min(state.project.stock.thickness, 10)
      const id = nextUniqueGeneratedId(state.project, 'f')
      const openCompositeOperation = state.creationTarget === 'construction' ? 'construction' as const : 'line' as const
      const profile = {
        start: clonePoint(state.pendingAdd.start),
        segments: openSegments.map(cloneSegment),
        closed: false,
      }
      // A Line engraves on its enclosing solid's surface (pocket floor or
      // add top); inherit that Z so Follow Line doesn't carve in the air
      // inside a pocket. Construction paths keep the stock-derived default.
      const lineTopZ = openCompositeOperation === 'line'
        ? inferLineTopZFromEnclosingFeature(state.project, profile, depth)
        : depth
      const feature: SketchFeature = {
        id,
        name: openCompositeOperation === 'construction'
          ? `Construction ${resolvedProjectFeatures(state.project).filter(isConstruction).length + 1}`
          : `Composite ${state.project.features.length + 1}`,
        kind: 'composite',
        folderId: null,
        sketch: {
          profile,
          origin: { x: 0, y: 0 },
          orientationAngle: 90,
          dimensions: [],
          constraints: [],
        },
        operation: openCompositeOperation,
        ...newFeatureSpan(state.project, lineTopZ),
        visible: true,
        locked: false,
      }

      state.addFeature(feature)
      set({ pendingAdd: rearmPendingAdd(state.pendingAdd) })
    },

    setPendingNgonSides: (n) =>
      set((s) => ({
        pendingAdd:
          s.pendingAdd?.shape === 'ngon'
            ? { ...s.pendingAdd, sides: Math.max(3, Math.min(50, Math.round(n))) }
            : s.pendingAdd,
      })),

    setPendingGearParams: (patch) =>
      set((s) => {
        if (s.pendingAdd?.shape !== 'gear') return {}
        const merged = { ...s.pendingAdd.params, ...patch }
        const params = normalizeGearCreationParams(merged)
        return {
          pendingAdd: {
            ...s.pendingAdd,
            // A bore the user cleared over a value arrives as `NaN`: it is the
            // draft-level refusal the gear validator reports (issue #1112 R2
            // item 12), so the creation clamp must not turn it into a valid
            // zero and hide the error. Every other value keeps its clamp, and a
            // typed bore replaces the refusal in the same call.
            params: Number.isFinite(merged.boreDiameter)
              ? params
              : { ...params, boreDiameter: Number.NaN },
          },
        }
      }),

    setPendingGearRadiusAt: (point) =>
      set((s) => {
        if (s.pendingAdd?.shape !== 'gear' || !s.pendingAdd.anchor) {
          return {}
        }
        const minSize = convertLength(0.01, 'mm', s.project.meta.units)
        const outsideRadius = Math.max(
          minSize,
          Math.hypot(point.x - s.pendingAdd.anchor.x, point.y - s.pendingAdd.anchor.y),
        )
        return {
          pendingAdd: {
            ...s.pendingAdd,
            outsideRadius,
            params: s.pendingAdd.outsideRadius === null
              ? defaultGearCreationParams(outsideRadius)
              : s.pendingAdd.params,
          },
        }
      }),

    completePendingGear: () => {
      const state = get()
      if (state.pendingAdd?.shape !== 'gear' || !state.pendingAdd.anchor || state.pendingAdd.outsideRadius === null) {
        return []
      }
      if (refusesSquareAroundSketch(state)) return []
      const depth = Math.min(state.project.stock.thickness, 10)
      const createdIds = state.addGearFeature(
        `Gear ${state.project.features.length + 1}`,
        state.pendingAdd.anchor,
        state.pendingAdd.outsideRadius,
        state.pendingAdd.params,
        depth,
      )
      if (createdIds.length > 0) {
        set({ pendingAdd: rearmPendingAdd(state.pendingAdd) })
      }
      return createdIds
    },

    setPendingRectCorner: (n) =>
      set((s) => ({
        pendingAdd:
          s.pendingAdd?.shape === 'roundrect' || s.pendingAdd?.shape === 'chamferrect'
            ? { ...s.pendingAdd, corner: Math.max(0, n) }
            : s.pendingAdd,
      })),

    placePendingSlotAt: (p3) => {
      const state = get()
      if (!state.pendingAdd || state.pendingAdd.shape !== 'slot' || state.pendingAdd.points.length < 2) return

      const p1 = state.pendingAdd.points[0]
      const p2 = state.pendingAdd.points[1]

      const axisX = p2.x - p1.x
      const axisY = p2.y - p1.y
      const axisLen = Math.hypot(axisX, axisY)
      if (axisLen < 1e-10) return

      const perp = Math.abs((p3.x - p1.x) * axisY - (p3.y - p1.y) * axisX) / axisLen
      const width = perp * 2
      if (width < 1e-10) return

      const depth = Math.min(state.project.stock.thickness, 10)
      state.addSlotFeature(`Slot ${state.project.features.length + 1}`, p1, p2, width, depth)
      set({ pendingAdd: rearmPendingAdd(state.pendingAdd) })
    },

    placePendingNgonAt: (point) => {
      const state = get()
      if (!state.pendingAdd || state.pendingAdd.shape !== 'ngon' || !state.pendingAdd.anchor) return
      const { anchor, sides } = state.pendingAdd
      const circumradius = Math.hypot(point.x - anchor.x, point.y - anchor.y)
      if (circumradius < 1e-10) return
      const firstVertexAngle = Math.atan2(point.y - anchor.y, point.x - anchor.x)
      const depth = Math.min(state.project.stock.thickness, 10)
      const NGON_NAMES: Record<number, string> = {
        3: 'Triangle', 4: 'Square', 5: 'Pentagon', 6: 'Hexagon',
        7: 'Heptagon', 8: 'Octagon', 9: 'Nonagon', 10: 'Decagon',
        11: 'Hendecagon', 12: 'Dodecagon',
      }
      const baseName = NGON_NAMES[sides] ?? `Polygon${sides}`
      const name = `${baseName} ${state.project.features.length + 1}`
      state.addNgonFeature(name, anchor.x, anchor.y, sides, circumradius, firstVertexAngle, depth)
      set({ pendingAdd: rearmPendingAdd(state.pendingAdd) })
    },
  }
}
