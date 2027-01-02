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

import { stockAxisTarget } from '../../store/helpers/modelPlacement'
import type { MouseEvent, MutableRefObject, RefObject } from 'react'
import type {
  OpenProfileEndpoint,
  PendingAddTool,
  PendingConstraint,
  PendingDimensionTool,
  PendingFeatureDistribution,
  PendingMoveTool,
  PendingOffsetTool,
  PendingShapeActionTool,
  PendingSketchEdit,
  PendingTransformTool,
  SelectionState,
  SketchControlRef,
  SketchEditTool,
  TapeMeasureState,
  PendingTextLayout,
} from '../../store/types'
import type { DimensionAnchor, DimensionAnnotation, Point, Project, SketchFeature } from '../../types/project'
import type { FeatureClipboardPayload } from '../../platform/featureClipboard'
import { formatLength, parseLengthInput } from '../../utils/units'
import { chamferDistanceFromPoint, filletRadiusFromPoint } from '../../store/helpers/referenceTransforms'
import { editableProjectFeatures } from '../../store/helpers/activeFace'
import { aroundModelBandAt, aroundSheet } from './aroundSheet'
import { referenceProjectFeatures } from '../../store/helpers/referenceFeatures'
import type { ReferencePickIntent } from './referencePickIntent'
import { resolveFeatureInstance, resolveFeatureInstances } from '../../store/helpers/resolveFeatures'
import { projectedMoveTarget } from '../../store/helpers/rotaryMove'
import { isCannedFeature } from '../../cannedShapes'
import { useNoticeStore } from '../../store/noticeStore'
import {
  canvasToWorld,
  computeSketchViewTransform,
} from './viewTransform'
import type { CanvasPoint, SketchViewState, ViewTransform } from './viewTransform'
import { findSketchInsertTarget, isLoopCloseCandidate, projectPointOntoLine, resolveOffsetPreview } from './draftGeometry'
import {
  compositeDraftPoints,
  findOpenProfileExtensionEndpoint,
  type PendingSketchExtension,
} from './draftHelpers'
import {
  findHitClampId,
  findHitFeatureId,
  findHitTabId,
  resolveFeatureSelectionHit,
  segmentHitTest,
} from './hitTest'
import { hitBackdrop } from './scenePrimitives'
import type { StockLabelRect } from './scenePrimitives'
import { resolveDrivingDimensionEdit } from '../../sketch/drivingDimensionResolver'
import { isDimensionDangling } from '../../sketch/dimensions'
import { anchorPointForIndex } from './profilePrimitives'
import { pickDimensionAt, pickDimensionLabelAt } from './dimensionRendering'
import { circleEdgeAnchorFromPoint, offsetForCursor } from '../../sketch/dimensions'
import type { ResolvedSnap } from './snappingHelpers'
import type { DimensionEditWorkflow } from './useDimensionEditWorkflow'
import type { DrivingDimensionWorkflow } from './useDrivingDimensionWorkflow'
import type { ConstraintWorkflow } from './useConstraintWorkflow'
import type { MoveWorkflow } from './useMoveWorkflow'
import type { TransformExactWorkflow } from './useTransformExactWorkflow'
import type { FilletWorkflow } from './useFilletWorkflow'
import type { UseSnapPreviewReturn } from './useSnapPreview'
import type { OverlapFeatureCandidate } from './useOverlapFeaturePicker'

const POLYGON_CLOSE_RADIUS = 12

interface PendingPreviewPoint {
  point: Point
  session: number
}

interface SketchEditPreviewPoint {
  point: Point
  mode: SketchEditTool
}

interface PendingSketchFillet {
  anchorIndex: number
  corner: Point
}

interface OpenEndpointHit {
  featureId: string
  endpoint: OpenProfileEndpoint
  anchor: Point
}

interface SegmentHit {
  segmentIndex: number
  point: Point
}

export interface ClickPlacementCtx {
  suppressClickRef: MutableRefObject<boolean>
  didPanRef: MutableRefObject<boolean>
  lastPointerTypeRef: MutableRefObject<string | null>
  isDraggingNodeRef: MutableRefObject<boolean>
  zoomWindowActive: boolean
  multiSelectMode: boolean
  clearOverlapFeaturePicker: () => void
  openOverlapFeaturePicker: (candidates: readonly OverlapFeatureCandidate[], additive: boolean) => void
  selectionRef: MutableRefObject<SelectionState>
  getReferencePickIntent: () => ReferencePickIntent
  showOtherSide: () => boolean
  projectRef: MutableRefObject<Project>
  pendingAddRef: MutableRefObject<PendingAddTool | null>
  pendingMoveRef: MutableRefObject<PendingMoveTool | null>
  pendingTransformRef: MutableRefObject<PendingTransformTool | null>
  pendingOffsetRef: MutableRefObject<PendingOffsetTool | null>
  pendingFeatureDistributionRef: MutableRefObject<PendingFeatureDistribution | null>
  pendingShapeActionRef: MutableRefObject<PendingShapeActionTool | null>
  viewStateRef: MutableRefObject<SketchViewState>
  pendingConstraintRef: MutableRefObject<PendingConstraint | null>
  pendingSketchEditRef: MutableRefObject<PendingSketchEdit | null>
  pendingDimensionRef: MutableRefObject<PendingDimensionTool | null>
  dimensionDeleteArmedRef: MutableRefObject<boolean>
  deleteHoverDimIdRef: MutableRefObject<string | null>
  selectedAnnotationIdRef: MutableRefObject<string | null>
  pendingSketchExtensionRef: MutableRefObject<PendingSketchExtension | null>
  pendingSketchFilletRef: MutableRefObject<PendingSketchFillet | null>
  sketchEditPreviewRef: MutableRefObject<SketchEditPreviewPoint | null>
  pendingClipboardPlacementRef: MutableRefObject<FeatureClipboardPayload | null>
  originPreviewPointRef: MutableRefObject<PendingPreviewPoint | null>
  tapeMeasureRef: MutableRefObject<TapeMeasureState | null>
  constraintLabelRectsRef: MutableRefObject<Array<{ featureId: string; constraintId: string; cx: number; cy: number; halfW: number; halfH: number }>>
  stockLabelRectsRef: MutableRefObject<StockLabelRect[]>
  canvasRef: RefObject<HTMLCanvasElement | null>

  snap: UseSnapPreviewReturn
  dimEdit: DimensionEditWorkflow
  drivingWf: DrivingDimensionWorkflow
  move: MoveWorkflow
  transformExact: TransformExactWorkflow
  fillet: FilletWorkflow
  constraint: ConstraintWorkflow

  canvasCoordinates: (event: Pick<MouseEvent<HTMLCanvasElement> | globalThis.WheelEvent, 'clientX' | 'clientY'>) => CanvasPoint
  editableFeature: () => SketchFeature | null
  endpointFromSketchExtension: (kind: PendingSketchExtension['kind']) => OpenProfileEndpoint
  findOpenEndpointHit: (
    rawPoint: Point,
    vt: ViewTransform,
    options?: { featureIds?: Set<string>; exclude?: OpenEndpointHit | null },
  ) => OpenEndpointHit | null
  findSketchSegmentHit: (
    profile: SketchFeature['sketch']['profile'],
    rawPoint: Point,
    vt: ViewTransform,
  ) => SegmentHit | null
  hitEditableControl: (point: CanvasPoint, options?: { includeSegments?: boolean }) => SketchControlRef | null

  scheduleDraw: () => void
  applyLock: (point: Point, reference: Point) => Point

  setPendingPreviewPointRef: (nextPoint: PendingPreviewPoint | null) => void
  setPendingMovePreviewPointRef: (nextPoint: PendingPreviewPoint | null) => void
  setPendingTransformPreviewPointRef: (nextPoint: PendingPreviewPoint | null) => void
  setPendingOffsetPreviewPointRef: (nextPoint: PendingPreviewPoint | null) => void
  setPendingOffsetRawPreviewPointRef: (nextPoint: PendingPreviewPoint | null) => void
  setClipboardPlacementPreviewPoint: (nextPoint: Point | null) => void

  tapeMeasureClick: (point: Point) => void
  placeClipboardAt: (point: Point) => void
  cancelPendingDimension: () => void
  addDimensionAnnotation: (annotation: {
    type: DimensionAnnotation['type']
    a: DimensionAnchor
    b?: DimensionAnchor
    c?: DimensionAnchor
    offset: number
    visible: boolean
    locked: boolean
    textOverride: string | null
    precisionOverride: number | null
  }) => void
  pendingDimensionPick: (anchor: DimensionAnchor) => void
  deleteDimensionAnnotation: (id: string) => void
  selectAnnotation: (id: string | null) => void
  selectFeature: (id: string | null, additive?: boolean) => void
  selectTab: (id: string, additive?: boolean) => void
  selectClamp: (id: string, additive?: boolean) => void
  selectBackdrop: () => void
  setConstraintAnchor: (anchor: { point: Point; snapMode: ResolvedSnap['mode'] }) => void
  setConstraintReference: (reference: {
    point: Point
    featureId: string | null
    snapMode: ResolvedSnap['mode']
    segment?: { a: Point; b: Point } | undefined
    intersection?: ResolvedSnap['intersection']
  }) => void
  insertFeaturePoint: (featureId: string, point: { kind: PendingSketchExtension['kind']; point: Point } | { kind: 'segment'; segmentIndex: number; point: Point; t: number }) => void
  joinOpenFeatureEndpoints: (
    featureId: string,
    sourceEndpoint: OpenProfileEndpoint,
    targetFeatureId: string,
    targetEndpoint: OpenProfileEndpoint,
  ) => boolean
  deleteFeaturePoint: (featureId: string, index: number) => void
  deleteFeatureSegment: (featureId: string, segmentIndex: number) => void
  disconnectFeaturePoint: (featureId: string, index: number) => void
  filletFeaturePoint: (featureId: string, anchorIndex: number, radius: number) => void
  chamferFeaturePoint: (featureId: string, anchorIndex: number, distance: number) => void
  setPendingSketchSubject: (subject: NonNullable<PendingSketchEdit['subject']>) => void
  cancelPendingSketchEdit: () => void
  trimFeatureSegment: (subject: { featureId: string; segmentIndex: number; point?: Point; t?: number }, cutter: { featureId: string; segmentIndex: number; point?: Point; t?: number }) => string[]
  extendFeatureEndpoint: (subject: { featureId: string; segmentIndex: number; point?: Point; t?: number }, target: { featureId: string; segmentIndex: number; point?: Point; t?: number }) => string[]
  setPendingAddAnchor: (point: Point) => void
  placePendingAddAt: (point: Point) => void
  placePendingSlotAt: (point: Point) => void
  placePendingNgonAt: (point: Point) => void
  setPendingGearRadiusAt: (point: Point) => void
  placePendingTextAt: (point: Point) => void
  placeOriginAt: (point: Point) => void
  addPendingPolygonPoint: (point: Point) => void
  completePendingPolygon: () => void
  addPendingCompositePoint: (point: Point) => void
  completePendingComposite: () => void
  setPendingMoveFrom: (point: Point) => void
  setPendingTransformReferenceStart: (point: Point) => void
  setPendingTransformReferenceEnd: (point: Point) => void
  completePendingTransform: (point: Point) => void
  completePendingOffset: (distance: number) => void
  cancelPendingOffset: () => void
  setFeatureDistributionGuide: (featureId: string) => void
  setFeatureDistributionRadialCenter: (center: Point) => void
  setTextLayoutGuide: (featureId: string) => void
  setTextLayoutCenter: (center: Point | null) => void
  pendingTextLayoutRef: MutableRefObject<PendingTextLayout | null>
  beginHistoryTransaction: () => void
}

export interface UseClickPlacementReturn {
  handleClick: (event: MouseEvent<HTMLCanvasElement>) => void
}

export function useClickPlacement(ctx: ClickPlacementCtx): UseClickPlacementReturn {
  const {
    suppressClickRef,
    didPanRef,
    lastPointerTypeRef,
    isDraggingNodeRef,
    zoomWindowActive,
    multiSelectMode,
    clearOverlapFeaturePicker,
    openOverlapFeaturePicker,
    selectionRef,
    projectRef,
    getReferencePickIntent,
    showOtherSide,
    pendingAddRef,
    pendingMoveRef,
    pendingTransformRef,
    pendingOffsetRef,
    pendingFeatureDistributionRef,
    pendingShapeActionRef,
    viewStateRef,
    pendingConstraintRef,
    pendingSketchEditRef,
    pendingDimensionRef,
    dimensionDeleteArmedRef,
    deleteHoverDimIdRef,
    selectedAnnotationIdRef,
    pendingSketchExtensionRef,
    pendingSketchFilletRef,
    sketchEditPreviewRef,
    pendingClipboardPlacementRef,
    originPreviewPointRef,
    tapeMeasureRef,
    constraintLabelRectsRef,
    stockLabelRectsRef,
    canvasRef,
    snap,
    dimEdit,
    drivingWf,
    move,
    transformExact,
    fillet,
    constraint,
    canvasCoordinates,
    editableFeature,
    endpointFromSketchExtension,
    findOpenEndpointHit,
    findSketchSegmentHit,
    hitEditableControl,
    scheduleDraw,
    applyLock,
    setPendingPreviewPointRef,
    setPendingMovePreviewPointRef,
    setPendingTransformPreviewPointRef,
    setPendingOffsetPreviewPointRef,
    setPendingOffsetRawPreviewPointRef,
    setClipboardPlacementPreviewPoint,
    tapeMeasureClick,
    placeClipboardAt,
    cancelPendingDimension,
    addDimensionAnnotation,
    pendingDimensionPick,
    deleteDimensionAnnotation,
    selectAnnotation,
    selectFeature,
    selectTab,
    selectClamp,
    selectBackdrop,
    setConstraintAnchor,
    setConstraintReference,
    insertFeaturePoint,
    joinOpenFeatureEndpoints,
    deleteFeaturePoint,
    deleteFeatureSegment,
    disconnectFeaturePoint,
    filletFeaturePoint,
    chamferFeaturePoint,
    setPendingSketchSubject,
    cancelPendingSketchEdit,
    trimFeatureSegment,
    extendFeatureEndpoint,
    setPendingAddAnchor,
    placePendingAddAt,
    placePendingSlotAt,
    placePendingNgonAt,
    setPendingGearRadiusAt,
    placePendingTextAt,
    placeOriginAt,
    addPendingPolygonPoint,
    completePendingPolygon,
    addPendingCompositePoint,
    completePendingComposite,
    setPendingMoveFrom,
    setPendingTransformReferenceStart,
    setPendingTransformReferenceEnd,
    completePendingTransform,
    completePendingOffset,
    cancelPendingOffset,
    setFeatureDistributionGuide,
    setFeatureDistributionRadialCenter,
    setTextLayoutGuide,
    setTextLayoutCenter,
    pendingTextLayoutRef,
    beginHistoryTransaction,
  } = ctx

  function handleClick(event: MouseEvent<HTMLCanvasElement>) {
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }

    if (zoomWindowActive) {
      return
    }

    if (didPanRef.current) {
      didPanRef.current = false
      return
    }

    const selection = selectionRef.current
    const project = projectRef.current
    const pendingAdd = pendingAddRef.current
    const pendingMove = pendingMoveRef.current
    const pendingTransform = pendingTransformRef.current
    const pendingOffset = pendingOffsetRef.current
    const pendingFeatureDistribution = pendingFeatureDistributionRef.current
    const pendingShapeAction = pendingShapeActionRef.current
    const viewState = viewStateRef.current
    const dimensionEdit = dimEdit.dimensionEditRef.current
    if (isDraggingNodeRef.current) return

    const point = canvasCoordinates(event)
    const canvas = canvasRef.current
    if (!canvas) return

    clearOverlapFeaturePicker()

    const vt = computeSketchViewTransform(project, canvas.width, canvas.height, viewState)
    const world = canvasToWorld(point.cx, point.cy, vt)
    // The Around sheet folds a canned shape's drawing, so the hit tests below
    // must fold the same way (issue #1112 L).
    const sheet = aroundSheet(project)
    const pendingConstraint = pendingConstraintRef.current
    const constraintRefPickingClick = !!pendingConstraint && !!pendingConstraint.anchor && !pendingConstraint.reference
    const resolvedSnap = snap.resolveCurrentSketchSnap(world, vt, {
      excludeActiveEditGeometry: constraintRefPickingClick,
    })
    const pickedPoint = snap.requiresResolvedSnapForPointPick() && !resolvedSnap.mode ? null : resolvedSnap.point

    if (pendingFeatureDistribution?.pickTarget === 'radial-center') {
      setFeatureDistributionRadialCenter(pickedPoint ?? world)
      return
    }

    if (pendingFeatureDistribution?.pickTarget === 'guide') {
      const guideHit = resolveFeatureSelectionHit(world, getReferencePickIntent() ? referenceProjectFeatures(project, showOtherSide()) : editableProjectFeatures(project), vt, sheet)
      if (guideHit.kind === 'direct') {
        setFeatureDistributionGuide(guideHit.featureId)
      } else if (guideHit.kind === 'ambiguous') {
        const guideId = guideHit.candidateIds.find((id) => !pendingFeatureDistribution.sourceIds.includes(id))
        if (guideId) setFeatureDistributionGuide(guideId)
      }
      return
    }

    // Picking a guide for text-on-path, or the centre for text-on-arc. The run
    // being laid out is itself a feature now, so it has to be excluded from the
    // guide hit — text cannot follow its own outline.
    const pendingTextLayout = pendingTextLayoutRef.current
    if (pendingTextLayout?.pickTarget === 'guide') {
      const guideHit = resolveFeatureSelectionHit(world, getReferencePickIntent() ? referenceProjectFeatures(project, showOtherSide()) : editableProjectFeatures(project), vt, sheet)
      if (guideHit.kind === 'direct' && guideHit.featureId !== pendingTextLayout.featureId) {
        setTextLayoutGuide(guideHit.featureId)
      } else if (guideHit.kind === 'ambiguous') {
        const guideId = guideHit.candidateIds.find((id) => id !== pendingTextLayout.featureId)
        if (guideId) setTextLayoutGuide(guideId)
      }
      return
    }

    if (pendingTextLayout?.pickTarget === 'center') {
      setTextLayoutCenter(pickedPoint ?? world)
      return
    }

    // ── Delete-dimension mode: click a dimension to remove it (stays armed) ──
    if (!pendingAdd && dimensionDeleteArmedRef.current) {
      if (project.meta.showDimensions) {
        const hit = pickDimensionAt(project, vt, point, 8)
        if (hit) {
          deleteDimensionAnnotation(hit)
          deleteHoverDimIdRef.current = null
        }
      }
      return
    }

    // ── Tape measure: each click sets/advances the transient measurement ──
    if (!pendingAdd && tapeMeasureRef.current) {
      tapeMeasureClick(resolvedSnap.point)
      return
    }

    // ── Permanent dimension placement ──
    const pendingDim = pendingAdd ? null : pendingDimensionRef.current
    if (pendingDim) {
      const anchor: DimensionAnchor = resolvedSnap.anchor ?? { kind: 'free', point: resolvedSnap.point }
      const need = pendingDim.type === 'angle' ? 3 : 2
      const picked = [pendingDim.a, pendingDim.b, pendingDim.c].filter(Boolean).length
      // Radius/diameter have no cursor-driven offset (line is always center→edge),
      // so commit immediately on the final anchor click instead of asking for an
      // extra "click to place" step.
      const isRadial = pendingDim.type === 'radius' || pendingDim.type === 'diameter'
      // For radius/diameter the first click MUST identify a circle/arc center —
      // otherwise the dimension would be measured between arbitrary points and
      // the value would be meaningless. Silently ignore non-center clicks; the
      // CanvasWorkflowPanel already says "Click the circle / arc center".
      if (isRadial && picked === 0 && anchor.kind !== 'center') {
        return
      }
      if (isRadial && picked === need - 1) {
        // If the edge click landed off-circle (or via a non-anchored snap), but
        // anchor a pins the circle's center, project onto that circle and store
        // an angle-relative anchor so the dim direction follows the feature.
        const edgeAnchor =
          anchor.kind === 'free' && pendingDim.a
            ? (circleEdgeAnchorFromPoint(anchor.point, pendingDim.a, project) ?? anchor)
            : anchor
        addDimensionAnnotation({
          type: pendingDim.type,
          a: pendingDim.a!,
          b: edgeAnchor,
          offset: 0,
          visible: true,
          locked: false,
          textOverride: null,
          precisionOverride: null,
        })
        cancelPendingDimension()
        return
      }
      if (picked < need) {
        pendingDimensionPick(anchor)
        return
      }
      // All anchors picked → this click chooses the offset and commits.
      const temp: DimensionAnnotation = {
        id: '__commit__',
        type: pendingDim.type,
        a: pendingDim.a!,
        b: pendingDim.b ?? undefined,
        c: pendingDim.c ?? undefined,
        offset: 0,
        visible: true,
        locked: false,
        textOverride: null,
        precisionOverride: null,
      }
      const off = offsetForCursor(temp, project, world) ?? 0
      addDimensionAnnotation({
        type: pendingDim.type,
        a: pendingDim.a!,
        b: pendingDim.b ?? undefined,
        c: pendingDim.c ?? undefined,
        offset: off,
        visible: true,
        locked: false,
        textOverride: null,
        precisionOverride: null,
      })
      cancelPendingDimension()
      return
    }

    if (pendingClipboardPlacementRef.current) {
      if (!pickedPoint) {
        return
      }
      placeClipboardAt(pickedPoint)
      setClipboardPlacementPreviewPoint(null)
      return
    }

    // ── Driving dimension: click a dimension label to edit the underlying geometry ──
    if (selection.mode === 'feature' && !pendingAdd && !pendingMove && !pendingTransform && !pendingOffset && !pendingShapeAction && !pendingConstraint && !dimensionDeleteArmedRef.current && !tapeMeasureRef.current && !pendingDimensionRef.current && project.meta.showDimensions) {
      const hitLabel = pickDimensionLabelAt(project, vt, point, 10)
      if (hitLabel) {
        const dim = project.annotations.find((d) => d.id === hitLabel)
        if (dim && !dim.locked && !isDimensionDangling(dim, project)) {
          const resolved = resolveDrivingDimensionEdit(dim, project)
          if (resolved && !('disabled' in resolved)) { drivingWf.beginDrivingEdit(resolved); return }
        }
      }
      for (const rect of stockLabelRectsRef.current) {
        if (point.cx >= rect.cx - rect.halfW && point.cx <= rect.cx + rect.halfW && point.cy >= rect.cy - rect.halfH && point.cy <= rect.cy + rect.halfH) {
          const axis = rect.axis
          const held = axis === 'width' ? 'left' : 'top'
          const resolved = drivingWf.resolveStockLabelClick(axis, held)
          if (resolved) { drivingWf.beginDrivingEdit(resolved); return }
        }
      }
    }

    // ── Select an existing dimension annotation (plain select mode) ──
    if (
      selection.mode === 'feature'
      && !pendingAdd && !pendingMove && !pendingTransform && !pendingOffset
      && !pendingShapeAction && !pendingConstraint
      && project.meta.showDimensions
    ) {
      const hitDim = pickDimensionAt(project, vt, point, 8)
      if (hitDim) {
        // Don't select if a driving edit is active for this dimension
        if (!drivingWf.drivingEditRef.current) {
          selectAnnotation(hitDim)
          return
        }
        return
      }
      if (selectedAnnotationIdRef.current && !drivingWf.drivingEditRef.current) {
        selectAnnotation(null)
      }
    }

    if (pendingConstraint && !pendingConstraint.anchor) {
      if (!pickedPoint) {
        return
      }
      setConstraintAnchor({
        point: pickedPoint,
        snapMode: resolvedSnap.mode,
      })
      return
    }

    if (pendingConstraint && pendingConstraint.anchor && !pendingConstraint.reference) {
      if (!pickedPoint) {
        return
      }
      const lockedPickedPoint = applyLock(pickedPoint, pendingConstraint.anchor.point)
      const targetFeatureId = findHitFeatureId(lockedPickedPoint, editableProjectFeatures(project), vt, sheet)
      const targetId =
        targetFeatureId && targetFeatureId !== pendingConstraint.featureId
          ? targetFeatureId
          : null
      setConstraintReference({
        point: lockedPickedPoint,
        featureId: targetId,
        snapMode: resolvedSnap.mode,
        segment: resolvedSnap.mode === 'perpendicular' ? resolvedSnap.perpendicularSegment : undefined,
        intersection: resolvedSnap.mode === 'intersection' ? resolvedSnap.intersection : undefined,
      })
      const dx = pendingConstraint.anchor.point.x - lockedPickedPoint.x
      const dy = pendingConstraint.anchor.point.y - lockedPickedPoint.y
      const currentDistance = Math.hypot(dx, dy)
      constraint.setConstraintDistanceInput(formatLength(currentDistance, project.meta.units))
      return
    }

    if (selection.mode === 'sketch_edit') {
      if (selection.selectedNode?.type === 'feature' && selection.selectedFeatureId) {
        const feature = editableFeature()
        if (feature && selection.sketchEditTool === 'add_point') {
          if (pendingSketchExtensionRef.current) {
            const sourceEndpoint = endpointFromSketchExtension(pendingSketchExtensionRef.current.kind)
            const targetEndpoint = findOpenEndpointHit(world, vt, {
              exclude: {
                featureId: selection.selectedFeatureId,
                endpoint: sourceEndpoint,
                anchor: pendingSketchExtensionRef.current.anchor,
              },
            })
            if (targetEndpoint) {
              const joined = joinOpenFeatureEndpoints(
                selection.selectedFeatureId,
                sourceEndpoint,
                targetEndpoint.featureId,
                targetEndpoint.endpoint,
              )
              if (joined) {
                pendingSketchExtensionRef.current = null
                sketchEditPreviewRef.current = null
                scheduleDraw()
              }
              return
            }

            if (!pickedPoint) {
              return
            }
            const lockedPickedPoint = applyLock(pickedPoint, pendingSketchExtensionRef.current.anchor)
            insertFeaturePoint(selection.selectedFeatureId, {
              kind: pendingSketchExtensionRef.current.kind,
              point: lockedPickedPoint,
            })
            pendingSketchExtensionRef.current = null
            sketchEditPreviewRef.current = null
            scheduleDraw()
            return
          }

          const endpoint = findOpenProfileExtensionEndpoint(feature.sketch.profile, world, vt)
          if (endpoint) {
            pendingSketchExtensionRef.current = endpoint
            sketchEditPreviewRef.current = { point: endpoint.anchor, mode: 'add_point' }
            scheduleDraw()
            return
          }

          if (!pickedPoint) {
            return
          }

          const target = findSketchInsertTarget(feature.sketch.profile, pickedPoint, vt)
          if (target?.kind === 'segment') {
            insertFeaturePoint(selection.selectedFeatureId, target)
          }
          return
        }

        if (feature && selection.sketchEditTool === 'delete_point') {
          const control = hitEditableControl(point, { includeSegments: false })
          if (control?.kind === 'anchor') {
            deleteFeaturePoint(selection.selectedFeatureId, control.index)
          }
          return
        }

        if (feature && selection.sketchEditTool === 'delete_segment') {
          const target = findSketchSegmentHit(feature.sketch.profile, world, vt)
          if (target) {
            deleteFeatureSegment(selection.selectedFeatureId, target.segmentIndex)
            sketchEditPreviewRef.current = null
            scheduleDraw()
          }
          return
        }

        if (feature && (selection.sketchEditTool === 'trim' || selection.sketchEditTool === 'extend')) {
          const pending = pendingSketchEditRef.current
          if (pending && pending.phase === 'pick-subject') {
            const hit = segmentHitTest(world, project, vt, { openOnly: true })
            if (hit) {
              setPendingSketchSubject({
                featureId: hit.featureId,
                segmentIndex: hit.segmentIndex,
                point: hit.point,
                t: hit.t,
              })
              sketchEditPreviewRef.current = { point: hit.point, mode: selection.sketchEditTool }
              scheduleDraw()
            }
            return
          }
          if (pending && pending.phase === 'pick-reference' && pending.subject) {
            const hit = segmentHitTest(world, project, vt, { openOnly: false, referenceFeatures: getReferencePickIntent() === 'segment' ? referenceProjectFeatures(project, showOtherSide()) : undefined })
            if (hit) {
              const ref = {
                featureId: hit.featureId,
                segmentIndex: hit.segmentIndex,
                point: hit.point,
                t: hit.t,
              }
              // A generated shape's stored profile is only its placement
              // frame, so it cannot be a reference edge. Say why instead of
              // treating the click as empty space (#1112 A2).
              const refFeature = resolveFeatureInstance(project, ref.featureId)
              if (isCannedFeature(refFeature)) {
                useNoticeStore.getState().showNotice('sketch.canned.trimRefused')
                return
              }
              if (pending.tool === 'trim') {
                trimFeatureSegment(pending.subject, ref)
              } else {
                extendFeatureEndpoint(pending.subject, ref)
              }
              cancelPendingSketchEdit()
              sketchEditPreviewRef.current = null
              scheduleDraw()
            }
            return
          }
        }

        if (feature && selection.sketchEditTool === 'disconnect') {
          const control = hitEditableControl(point, { includeSegments: false })
          if (control?.kind === 'anchor') {
            disconnectFeaturePoint(selection.selectedFeatureId, control.index)
            sketchEditPreviewRef.current = null
            scheduleDraw()
          }
          return
        }

        if (feature && (selection.sketchEditTool === 'fillet' || selection.sketchEditTool === 'chamfer')) {
          if (pendingSketchFilletRef.current) {
            const typedRadius = fillet.filletDimensionEditRef.current
              ? parseLengthInput(fillet.filletDimensionEditRef.current.radius, project.meta.units)
              : null
            if (typedRadius !== null && typedRadius > 0) {
              if (selection.sketchEditTool === 'chamfer') {
                chamferFeaturePoint(selection.selectedFeatureId, pendingSketchFilletRef.current.anchorIndex, typedRadius)
              } else {
                filletFeaturePoint(selection.selectedFeatureId, pendingSketchFilletRef.current.anchorIndex, typedRadius)
              }
            } else {
              if (!pickedPoint) {
                return
              }
              const radius = selection.sketchEditTool === 'chamfer'
                ? chamferDistanceFromPoint(feature, pendingSketchFilletRef.current.anchorIndex, pickedPoint)
                : filletRadiusFromPoint(feature, pendingSketchFilletRef.current.anchorIndex, pickedPoint)
              if (radius) {
                if (selection.sketchEditTool === 'chamfer') {
                  chamferFeaturePoint(selection.selectedFeatureId, pendingSketchFilletRef.current.anchorIndex, radius)
                } else {
                  filletFeaturePoint(selection.selectedFeatureId, pendingSketchFilletRef.current.anchorIndex, radius)
                }
              }
            }
            pendingSketchFilletRef.current = null
            sketchEditPreviewRef.current = null
            fillet.setFilletDimensionEdit(null)
            fillet.setFilletCornerPicked(false)
            scheduleDraw()
            return
          }

          const control = hitEditableControl(point, { includeSegments: false })
          if (control?.kind === 'anchor') {
            pendingSketchFilletRef.current = {
              anchorIndex: control.index,
              corner: anchorPointForIndex(feature.sketch.profile, control.index),
            }
            sketchEditPreviewRef.current = { point: pendingSketchFilletRef.current.corner, mode: 'add_point' }
            fillet.setFilletCornerPicked(true)
            scheduleDraw()
          }
          return
        }
      }

      if (selection.selectedNode?.type === 'feature' && selection.selectedFeatureId && !selection.sketchEditTool && !dimensionEdit) {
        const feature = editableFeature()
        if (feature) {
          const control = hitEditableControl(point)
          if (control && (control.kind === 'segment' || control.kind === 'anchor' || control.kind === 'arc_handle')) {
            const steps = dimEdit.computeEditStepsForControl(feature.sketch.profile, control)
            if (steps.length > 0) {
              dimEdit.editDimStepsRef.current = steps
              dimEdit.editDimStepIndexRef.current = 0
              dimEdit.dimensionEditFeatureIdRef.current = selection.selectedFeatureId
              beginHistoryTransaction()
              dimEdit.applyEditDimStep(0, steps, selection.selectedFeatureId, project.meta.units)
              return
            }
          }
        }
      }

      return
    }

    if (dimensionEdit) {
      dimEdit.commitEditDimension()
      return
    }

    if (pendingAdd) {
      if (!pickedPoint) {
        return
      }

      const snapped = pickedPoint

      if (pendingAdd.shape === 'origin') {
        originPreviewPointRef.current = null
        placeOriginAt(snapped)
        setPendingPreviewPointRef(null)
        return
      }

      if (pendingAdd.shape === 'polygon' || pendingAdd.shape === 'spline') {
        const lastPoint = pendingAdd.points[pendingAdd.points.length - 1]
        if (pendingAdd.points.length >= 3 && isLoopCloseCandidate(point, pendingAdd.points, vt, POLYGON_CLOSE_RADIUS)) {
          completePendingPolygon()
          setPendingPreviewPointRef(null)
          return
        }
        const lockedSnapped = lastPoint ? applyLock(snapped, lastPoint) : snapped
        if (!lastPoint || lastPoint.x !== lockedSnapped.x || lastPoint.y !== lockedSnapped.y) {
          addPendingPolygonPoint(lockedSnapped)
        }
        setPendingPreviewPointRef({ point: lockedSnapped, session: pendingAdd.session })
      } else if ((pendingAdd.shape === 'rect' || pendingAdd.shape === 'circle' || pendingAdd.shape === 'ellipse' || pendingAdd.shape === 'tab' || pendingAdd.shape === 'clamp' || pendingAdd.shape === 'roundrect' || pendingAdd.shape === 'chamferrect') && !pendingAdd.anchor) {
        setPendingAddAnchor(snapped)
        setPendingPreviewPointRef({ point: snapped, session: pendingAdd.session })
      } else if (pendingAdd.shape === 'rect' || pendingAdd.shape === 'circle' || pendingAdd.shape === 'ellipse' || pendingAdd.shape === 'tab' || pendingAdd.shape === 'clamp' || pendingAdd.shape === 'roundrect' || pendingAdd.shape === 'chamferrect') {
        placePendingAddAt(snapped)
        setPendingPreviewPointRef(null)
      } else if (pendingAdd.shape === 'slot') {
        const lastPoint = pendingAdd.points.length > 0 ? pendingAdd.points[pendingAdd.points.length - 1] : null
        const lockedSnapped = lastPoint ? applyLock(snapped, lastPoint) : snapped
        if (pendingAdd.points.length < 2) {
          addPendingPolygonPoint(lockedSnapped)
          setPendingPreviewPointRef({ point: lockedSnapped, session: pendingAdd.session })
        } else {
          placePendingSlotAt(lockedSnapped)
          setPendingPreviewPointRef(null)
        }
      } else if (pendingAdd.shape === 'ngon') {
        if (!pendingAdd.anchor) {
          setPendingAddAnchor(snapped)
          setPendingPreviewPointRef({ point: snapped, session: pendingAdd.session })
        } else {
          placePendingNgonAt(snapped)
          setPendingPreviewPointRef(null)
        }
      } else if (pendingAdd.shape === 'gear') {
        if (!pendingAdd.anchor) {
          setPendingAddAnchor(snapped)
          setPendingPreviewPointRef({ point: snapped, session: pendingAdd.session })
        } else if (pendingAdd.outsideRadius === null) {
          setPendingGearRadiusAt(snapped)
          setPendingPreviewPointRef({ point: snapped, session: pendingAdd.session })
        }
      } else if (pendingAdd.shape === 'text') {
        // A path layout is positioned by its baked guide, so a canvas click has
        // nothing to say about it — that one commits from the panel instead.
        if (pendingAdd.config.layout?.kind !== 'path') {
          placePendingTextAt(snapped)
          setPendingPreviewPointRef(null)
        }
      } else if (pendingAdd.shape === 'composite') {
        const draftPoints = compositeDraftPoints(pendingAdd)
        const closeCandidate =
          pendingAdd.currentMode !== 'arc' &&
          !pendingAdd.pendingArcEnd &&
          draftPoints.length >= 3 &&
          isLoopCloseCandidate(point, draftPoints, vt, POLYGON_CLOSE_RADIUS)

        if (closeCandidate) {
          completePendingComposite()
          setPendingPreviewPointRef(null)
          return
        }

        const compositeOrigin = pendingAdd.pendingArcEnd ?? pendingAdd.lastPoint ?? pendingAdd.start
        const lockedCompositeSnapped = compositeOrigin ? applyLock(snapped, compositeOrigin) : snapped
        addPendingCompositePoint(lockedCompositeSnapped)
        setPendingPreviewPointRef({ point: lockedCompositeSnapped, session: pendingAdd.session })
      }
      return
    }

    if (pendingMove) {
      if (pendingMove.modelPlacementBounds && pendingMove.fromPoint) {
        move.placeModelFromCanvas(resolvedSnap.point)
        return
      }
      if (pendingMove.fromPoint) {
        // A canned rotary move only travels along the bar (issue #1112 rt6-d),
        // so the target handed on is already the committed one: one direction,
        // one distance, one stored result.
        const target = pickedPoint && projectedMoveTarget(
          project,
          pendingMove,
          pendingMove.fromPoint,
          applyLock(pickedPoint, pendingMove.fromPoint),
        )
        move.handleTargetClick(target, lastPointerTypeRef.current)
        return
      }
      if (!pickedPoint) {
        return
      }

      setPendingMoveFrom(pickedPoint)
      setPendingMovePreviewPointRef({ point: pickedPoint, session: pendingMove.session })
      return
    }

    if (pendingTransform) {
      if (pendingTransform.modelAlignment) {
        const reference = resolvedSnap.point
        if (!pendingTransform.referenceStart) {
          setPendingTransformReferenceStart(reference)
          setPendingTransformPreviewPointRef({ point: reference, session: pendingTransform.session })
        } else if (!pendingTransform.referenceEnd) {
          const target = stockAxisTarget(pendingTransform.referenceStart, reference, 'x', false)
          if (!target) return
          setPendingTransformReferenceEnd(reference)
          setPendingTransformPreviewPointRef({ point: target, session: pendingTransform.session })
        }
        return
      }
      if (!pickedPoint) {
        return
      }

      const snapped = pickedPoint
      const constrainedPoint =
        pendingTransform.mode === 'resize' && pendingTransform.referenceStart && pendingTransform.referenceEnd
          ? projectPointOntoLine(snapped, pendingTransform.referenceStart, pendingTransform.referenceEnd)
          : snapped

      if (!pendingTransform.referenceStart) {
        setPendingTransformReferenceStart(snapped)
        setPendingTransformPreviewPointRef({ point: snapped, session: pendingTransform.session })
      } else if (!pendingTransform.referenceEnd) {
        setPendingTransformReferenceEnd(snapped)
        setPendingTransformPreviewPointRef({ point: snapped, session: pendingTransform.session })
        if (pendingTransform.mode === 'mirror') {
          completePendingTransform(snapped)
          setPendingTransformPreviewPointRef(null)
        }
      } else if (pendingTransform.mode === 'rotate' && pendingTransform.keepOriginals) {
        transformExact.setPendingRotateCopyPoint(constrainedPoint)
      } else {
        completePendingTransform(constrainedPoint)
        setPendingTransformPreviewPointRef(null)
      }
      return
    }

    if (pendingOffset) {
      const sourceFeatures = resolveFeatureInstances(project, pendingOffset.entityIds)
        .filter((f) => f.sketch.profile.closed)
      if (!pickedPoint) {
        return
      }
      const previewInput = resolveOffsetPreview(sourceFeatures, world, pickedPoint, resolvedSnap.mode, vt)
      if (previewInput) {
        completePendingOffset(previewInput.signedDistance)
      } else {
        cancelPendingOffset()
      }
      setPendingOffsetPreviewPointRef(null)
      setPendingOffsetRawPreviewPointRef(null)
      return
    }

    // Hit-test constraint labels for click-to-edit
    if (!pendingConstraint && !pendingAdd && !pendingMove && !pendingTransform && !pendingOffset) {
      for (const rect of constraintLabelRectsRef.current) {
        if (
          point.cx >= rect.cx - rect.halfW && point.cx <= rect.cx + rect.halfW &&
          point.cy >= rect.cy - rect.halfH && point.cy <= rect.cy + rect.halfH
        ) {
          const feature = resolveFeatureInstance(project, rect.featureId)
          const foundConstraint = feature?.sketch.constraints.find((c) => c.id === rect.constraintId)
          if (foundConstraint && typeof foundConstraint.value === 'number') {
            constraint.setConstraintEdit({
              featureId: rect.featureId,
              constraintId: rect.constraintId,
              value: formatLength(foundConstraint.value, project.meta.units),
            })
          }
          return
        }
      }
    }

    // Clamp bands and tabs are reference, not selection targets, on the sheet
    // (issue #395): a click there falls through to features and empty space.
    const hitClampId = sheet ? null : findHitClampId(world, project.clamps)
    if (hitClampId) {
      const additive = event.metaKey || event.ctrlKey || event.shiftKey || multiSelectMode
      selectClamp(hitClampId, additive)
      return
    }

    const hitTabId = sheet ? null : findHitTabId(world, project.tabs)
    if (hitTabId) {
      const additive = event.metaKey || event.ctrlKey || event.shiftKey || multiSelectMode
      selectTab(hitTabId, additive)
      return
    }

    // On Around a model is drawn and hit as a band, never as its flat
    // footprint: leaving the footprint in this hit test lets it steal a click
    // from a band that covers the same point (issue #1112 I2).
    const resolvedFeatures = editableProjectFeatures(project).filter((feature) => !sheet || feature.kind !== 'stl')
    const featureHit = resolveFeatureSelectionHit(world, resolvedFeatures, vt, sheet)
    // A model's band is on the sheet itself, so it is checked only when no
    // outline at the point claims the click first (issue #1112 I).
    const bandModelId = sheet ? aroundModelBandAt(sheet, world) : null
    const additive = event.metaKey || event.ctrlKey || event.shiftKey || multiSelectMode || !!pendingShapeAction

    if (featureHit.kind === 'direct') {
      // A canned shape cannot enter a join/cut workflow: the store refuses the
      // selection, so say why instead of leaving the click inert (#1112 A2).
      if (pendingShapeAction) {
        const hitFeature = resolvedFeatures.find((feature) => feature.id === featureHit.featureId)
        if (hitFeature && isCannedFeature(hitFeature)) {
          useNoticeStore.getState().showNotice('sketch.canned.actionRefused')
          return
        }
      }
      selectFeature(featureHit.featureId, additive)
    } else if (featureHit.kind === 'ambiguous') {
      const featuresById = new Map(resolvedFeatures.map((feature) => [feature.id, feature]))
      const hitCandidates: OverlapFeatureCandidate[] = []
      for (const id of featureHit.candidateIds) {
        const feature = featuresById.get(id)
        if (feature) {
          hitCandidates.push({ id: feature.id, name: feature.name, kind: feature.kind })
        }
      }
      openOverlapFeaturePicker(hitCandidates, additive)
    } else if (bandModelId !== null) {
      // A model inside the bar is drawn as a band on the sheet, so the band is
      // its click target (issue #1112 I): anywhere along the model's extent
      // selects the model the band names. A feature outline at the same point
      // still wins above, because it is the more precise thing drawn there.
      selectFeature(bandModelId, additive)
    } else if (project.backdrop?.visible && hitBackdrop(world, project.backdrop)) {
      selectBackdrop()
    } else if (!additive) {
      selectFeature(null)
    }
  }

  return { handleClick }
}
