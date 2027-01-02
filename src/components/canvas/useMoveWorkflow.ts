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

import {
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
  useEffect,
} from 'react'
import type { PendingMoveTool } from '../../store/types'
import type { Point, Project } from '../../types/project'
import { formatLength, parseLengthInput } from '../../utils/units'
import { computeMoveDistancePreviewPoint, type OperationDimEdit } from './manualEntry'
import { isMoveDistanceEdit, resolveMoveTargetClick } from './moveTargetClick'
import { modelMoveOverhang } from '../../store/helpers/modelPlacement'
import { projectedMoveTarget } from '../../store/helpers/rotaryMove'
import { useCanvasWorkflowPanel } from './useCanvasWorkflowPanel'

interface MovePreviewPoint {
  point: Point
  session: number
}

export interface MoveWorkflowCtx {
  projectRef: MutableRefObject<Project>
  operationDimEdit: OperationDimEdit | null
  setOperationDimEdit: Dispatch<SetStateAction<OperationDimEdit | null>>
  operationDimEditRef: MutableRefObject<OperationDimEdit | null>
  setCopyCountDraft: Dispatch<SetStateAction<string>>
  copyCountInputRef: RefObject<HTMLInputElement | null>
  pendingMove: PendingMoveTool | null
  pendingMoveRef: MutableRefObject<PendingMoveTool | null>
  pendingMovePreviewPointRef: MutableRefObject<MovePreviewPoint | null>
  setPendingMovePreviewPointRef: (nextPoint: MovePreviewPoint | null) => void
  cancelPendingMove: () => void
  setPendingMoveTo: (point: Point) => void
  completePendingMove: (toPoint: Point, copyCount?: number) => void
  containerRef: RefObject<HTMLDivElement | null>
  canvasRef: RefObject<HTMLCanvasElement | null>
  clearTransientCanvasState: () => void
}

export interface MoveWorkflow {
  moveWorkflowPanel: ReturnType<typeof useCanvasWorkflowPanel>
  moveDistanceEditActive: boolean
  copyCountPromptActive: boolean
  cancelMoveFromPanel: () => void
  placeModelFromCanvas: (target: Point) => void
  beginMoveDistanceEntry: (referencePoint: Point) => void
  /** A canvas click once the from point is set. `target` is null when a required snap did not resolve. */
  handleTargetClick: (target: Point | null, pointerType: string | null) => void
  editShownDistance: () => void
  beginMoveDistanceEntryFromPreview: () => void
  commitMoveDistanceEditFromPanel: () => void
}

export function useMoveWorkflow(ctx: MoveWorkflowCtx): MoveWorkflow {
  const {
    projectRef,
    operationDimEdit,
    setOperationDimEdit,
    operationDimEditRef,
    setCopyCountDraft,
    copyCountInputRef,
    pendingMove,
    pendingMoveRef,
    pendingMovePreviewPointRef,
    setPendingMovePreviewPointRef,
    cancelPendingMove,
    setPendingMoveTo,
    completePendingMove,
    containerRef,
    canvasRef,
    clearTransientCanvasState,
  } = ctx

  const moveDistanceEditActive =
    !!pendingMove
    && !!pendingMove.fromPoint
    && !!pendingMove.toPoint
    && isMoveDistanceEdit(operationDimEdit)
  const distanceShownOnly = isMoveDistanceEdit(operationDimEdit) && operationDimEdit.shownOnly === true
  const copyCountPromptActive =
    pendingMove?.mode === 'copy' && !!pendingMove.fromPoint && !!pendingMove.toPoint && !moveDistanceEditActive

  const moveWorkflowPanel = useCanvasWorkflowPanel({
    open: !!pendingMove,
    // Position model stays in one phase: typing X/Y sets toPoint for the live
    // preview, and a phase change would move focus from the field to the canvas.
    phaseKey: pendingMove?.modelPlacementBounds
      ? 'position'
      : pendingMove?.fromPoint
        ? (moveDistanceEditActive ? 'distance' : pendingMove.toPoint ? 'count' : 'to')
        : 'from',
    containerRef,
    canvasRef,
    clearTransientCanvasState,
    focusCanvasOnOpen: (!moveDistanceEditActive || distanceShownOnly) && !copyCountPromptActive,
    pageLevel: true,
  })

  function cancelMoveFromPanel() {
    cancelPendingMove()
    setPendingMovePreviewPointRef(null)
    setCopyCountDraft('1')
    setOperationDimEdit(null)
    moveWorkflowPanel.focusCanvasAfterAction()
  }

  function placeModelFromCanvas(target: Point) {
    const pending = pendingMoveRef.current
    if (!pending?.modelPlacementBounds) return
    if (modelMoveOverhang(projectRef.current, pending, target)) {
      setPendingMoveTo(target)
      setPendingMovePreviewPointRef({ point: target, session: pending.session })
      return
    }
    completePendingMove(target)
    setPendingMovePreviewPointRef(null)
    moveWorkflowPanel.focusCanvasAfterAction()
  }

  function beginMoveDistanceEntry(referencePoint: Point, shownOnly = false) {
    const pm = pendingMoveRef.current
    if (!pm?.fromPoint) return
    const dx = referencePoint.x - pm.fromPoint.x
    const dy = referencePoint.y - pm.fromPoint.y
    const distance = Math.hypot(dx, dy)
    setPendingMoveTo(referencePoint)
    setPendingMovePreviewPointRef({ point: referencePoint, session: pm.session })
    setOperationDimEdit({
      kind: pm.mode,
      distance: formatLength(distance, projectRef.current.meta.units),
      shownOnly,
    })
  }

  function editShownDistance() {
    setOperationDimEdit((current) => isMoveDistanceEdit(current) && current.shownOnly
      ? { ...current, shownOnly: false }
      : current)
  }

  /** Move: commit at the target. Copy: keep the target and ask for the number of copies. */
  function finishAtTarget(toPoint: Point) {
    const pm = pendingMoveRef.current
    if (!pm?.fromPoint) return
    if (pm.mode === 'move') {
      completePendingMove(toPoint)
      setPendingMovePreviewPointRef(null)
    } else {
      setPendingMoveTo(toPoint)
      setPendingMovePreviewPointRef({ point: toPoint, session: pm.session })
      setCopyCountDraft('1')
    }
    setOperationDimEdit(null)
    moveWorkflowPanel.focusCanvasAfterAction()
  }

  function handleTargetClick(target: Point | null, pointerType: string | null) {
    const pm = pendingMoveRef.current
    if (!pm?.fromPoint) return
    const action = resolveMoveTargetClick(pointerType, !!pm.toPoint, operationDimEditRef.current)
    if (action === 'apply') {
      commitMoveDistanceEditFromPanel()
      return
    }
    if (action === 'ignore' || !target) return
    // The second half of a double-click on the from point is not a target.
    if (Math.hypot(target.x - pm.fromPoint.x, target.y - pm.fromPoint.y) < 1e-9) return
    if (action === 'confirm') beginMoveDistanceEntry(target, true)
    else finishAtTarget(target)
  }

  function beginMoveDistanceEntryFromPreview() {
    const pm = pendingMoveRef.current
    if (!pm?.fromPoint) return
    const previewPoint =
      pendingMovePreviewPointRef.current?.session === pm.session
        ? pendingMovePreviewPointRef.current.point
        : pm.fromPoint
    beginMoveDistanceEntry(previewPoint)
  }

  function commitMoveDistanceEditFromPanel() {
    const currentEdit = operationDimEditRef.current
    if (!isMoveDistanceEdit(currentEdit)) return
    const pm = pendingMoveRef.current
    if (!pm?.fromPoint) return
    const distance = parseLengthInput(currentEdit.distance, projectRef.current.meta.units)
    if (distance === null) return
    const referencePoint = pm.toPoint ?? pendingMovePreviewPointRef.current?.point ?? pm.fromPoint
    // The typed distance is the preview's, so the point it commits is the one
    // the canvas drew: a canned rotary move projects (and clamps) here too
    // (issue #1112 rt6-d review). A copy passes through unchanged.
    const toPoint = projectedMoveTarget(
      projectRef.current,
      pm,
      pm.fromPoint,
      computeMoveDistancePreviewPoint(pm.fromPoint, referencePoint, distance),
    )
    finishAtTarget(toPoint)
  }

  // Focus the copy-count input when it becomes active
  useEffect(() => {
    if (!copyCountPromptActive) {
      return
    }
    const frame = window.requestAnimationFrame(() => {
      copyCountInputRef.current?.focus({ preventScroll: true })
      copyCountInputRef.current?.select()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [copyCountPromptActive, copyCountInputRef])

  // Update the move preview point as the user types a distance
  useEffect(() => {
    const pm = pendingMoveRef.current
    if (!operationDimEdit || !pm?.fromPoint) {
      return
    }
    if (operationDimEdit.kind !== 'move' && operationDimEdit.kind !== 'copy') {
      return
    }
    const units = projectRef.current.meta.units
    const distance = parseLengthInput(operationDimEdit.distance, units)
    if (distance === null) {
      return
    }
    setPendingMovePreviewPointRef({
      point: computeMoveDistancePreviewPoint(
        pm.fromPoint,
        pm.toPoint ?? pendingMovePreviewPointRef.current?.point ?? pm.fromPoint,
        distance,
      ),
      session: pm.session,
    })
  }, [operationDimEdit, pendingMovePreviewPointRef, pendingMoveRef, projectRef, setPendingMovePreviewPointRef])

  return {
    moveWorkflowPanel,
    moveDistanceEditActive,
    copyCountPromptActive,
    cancelMoveFromPanel,
    placeModelFromCanvas,
    beginMoveDistanceEntry,
    handleTargetClick,
    editShownDistance,
    beginMoveDistanceEntryFromPreview,
    commitMoveDistanceEditFromPanel,
  }
}
