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

import { useModelRecognitionStore } from '../store/modelRecognitionStore'
import { requestAuthoringFaceChange, switchWorkspaceFace } from '../store/workspaceFace'
import { useMemo } from 'react'
import type { QuickOperation } from '../components/cam/operationValidity'
import { useProjectStore } from '../store/projectStore'
import type { ProjectStore } from '../store/types'
import { getDefinitionId, getInstanceIdsForDefinition } from '../store/helpers/featureDefinitions'
import { commonSectionOfIds } from '../store/helpers/featureRoles'
import { resolveFeatureInstance } from '../store/helpers/resolveFeatures'
import { getCannedShapeEditor, isCannedFeature } from '../cannedShapes'
import { useTextEditRequestStore } from '../store/textEditRequestStore'
import { useNoticeStore } from '../store/noticeStore'
import { loadBundledToolLibrary } from '../toolLibrary'

type CenterTab = 'sketch' | 'preview3d' | 'simulation'
type RightTab = 'operations' | 'tools'

interface UseFeatureTreeActionsArgs {
  setCenterTab: (tab: CenterTab) => void
  setRightTab: (tab: RightTab) => void
  closeTreeContextMenu: () => void
  onSelectedOperationIdChange: (id: string | null) => void
}

type FeatureTreeActionStore = Pick<
  ProjectStore,
  | 'selectFeature'
  | 'selectFeatures'
  | 'enterSketchEdit'
  | 'enterTabEdit'
  | 'enterClampEdit'
  | 'deleteFeatures'
  | 'deleteTab'
  | 'deleteClamp'
  | 'deleteTabs'
  | 'deleteClamps'
  | 'startMoveFeature'
  | 'startCopyFeature'
  | 'startResizeFeature'
  | 'startRotateFeature'
  | 'startMirrorFeature'
  | 'startOffsetSelectedFeatures'
  | 'startJoinSelectedFeatures'
  | 'startCutSelectedFeatures'
  | 'beginConstraint'
  | 'startMoveTab'
  | 'startCopyTab'
  | 'startMoveClamp'
  | 'startCopyClamp'
  | 'setStockSourceFeature'
  | 'addOperation'
  | 'addFlatBottomVCarve'
  | 'updateOperation'
  | 'makeUnique'
  | 'groupSelectedFeaturesIntoNewFolder'
  | 'assignFeaturesToFolder'
  | 'addFeatureFolder'
  | 'expandCannedFeature'
  | 'project'
>

interface CreateFeatureTreeActionsArgs extends UseFeatureTreeActionsArgs {
  storeActions: FeatureTreeActionStore
}

export interface FeatureTreeActions {
  editSketch: (featureId: string) => void
  editText: (featureId: string) => void
  /**
   * Open a generated shape's own parameter editor — the same opener Properties
   * uses, so the two entry points can never drift (issue #1112 F2).
   */
  editCannedShape: (featureId: string) => void
  /** Replace a generated shape with its plain features (Properties' action). */
  expandCannedFeature: (featureId: string) => void
  constraint: (featureId: string) => void
  copyFeature: (featureId: string) => void
  makeUnique: (featureId: string) => void
  selectLinkedInstances: (featureId: string) => void
  moveFeature: (featureId: string) => void
  resizeFeature: (featureId: string) => void
  rotateFeature: (featureId: string) => void
  mirrorFeature: (featureId: string) => void
  offsetFeatures: () => void
  joinFeatures: () => void
  cutFeatures: () => void
  useAsStock: (featureId: string) => void
  deleteFeatures: (featureIds: string[]) => void
  createQuickOperation: (featureId: string, quickOp: QuickOperation) => Promise<void>
  addToOperation: (featureIds: string[], operationId: string) => void
  removeFromOperation: (featureIds: string[], operationId: string) => void
  groupFeatures: () => void
  assignToFolder: (featureIds: string[], folderId: string) => void
  createNewFolderAndAssign: (featureIds: string[]) => void
  editTab: (tabId: string) => void
  copyTab: (tabId: string) => void
  moveTab: (tabId: string) => void
  deleteTab: (tabId: string) => void
  deleteTabs: (tabIds: string[]) => void
  editClamp: (clampId: string) => void
  copyClamp: (clampId: string) => void
  moveClamp: (clampId: string) => void
  deleteClamp: (clampId: string) => void
  deleteClamps: (clampIds: string[]) => void
  /** Put the workspace on a ghost feature's face and select it there (issue #945). */
  switchFaceToEdit: (featureId: string) => void
  /** Open the confirmation for changing these features' authoring face. */
  changeAuthoringFace: (featureIds: string[]) => void
  /** Open Find pockets and holes for one imported model (issue #1206). */
  findModelCavities: (featureId: string) => void
}

export function createFeatureTreeActions({
  setCenterTab,
  setRightTab,
  closeTreeContextMenu,
  onSelectedOperationIdChange,
  storeActions,
}: CreateFeatureTreeActionsArgs): FeatureTreeActions {
  const {
    selectFeature,
    selectFeatures,
    enterSketchEdit,
    enterTabEdit,
    enterClampEdit,
    deleteFeatures,
    deleteTab,
    deleteClamp,
    deleteTabs,
    deleteClamps,
    startMoveFeature,
    startCopyFeature,
    startResizeFeature,
    startRotateFeature,
    startMirrorFeature,
    startOffsetSelectedFeatures,
    startJoinSelectedFeatures,
    startCutSelectedFeatures,
    beginConstraint,
    startMoveTab,
    startCopyTab,
    startMoveClamp,
    startCopyClamp,
    setStockSourceFeature,
    addOperation,
    addFlatBottomVCarve,
    updateOperation,
    makeUnique: storeMakeUnique,
    groupSelectedFeaturesIntoNewFolder,
    assignFeaturesToFolder,
    addFeatureFolder,
    expandCannedFeature: storeExpandCannedFeature,
    project,
  } = storeActions

  const runSketchAction = (action: () => void) => {
    action()
    setCenterTab('sketch')
    closeTreeContextMenu()
  }

  return {
    switchFaceToEdit: (featureId: string) => {
      const face = project.features.find((feature) => feature.id === featureId)?.authoringFace
      if (face && switchWorkspaceFace(face)) selectFeature(featureId)
      setCenterTab('sketch')
      closeTreeContextMenu()
    },
    changeAuthoringFace: (featureIds: string[]) => {
      requestAuthoringFaceChange(featureIds)
      closeTreeContextMenu()
    },
    findModelCavities: (featureId: string) => {
      useModelRecognitionStore.getState().requestModelRecognition(featureId)
      closeTreeContextMenu()
    },
    editCannedShape: (featureId: string) => {
      // The registered opener owns the dialog — for a sketch kind it is the
      // canvas panel, for Turn/Polygon the same typed dialog Properties opens.
      const canned = resolveFeatureInstance(project, featureId)?.canned
      const editor = canned ? getCannedShapeEditor(canned.kind) : null
      editor?.(featureId)
      closeTreeContextMenu()
    },
    expandCannedFeature: (featureId: string) => {
      storeExpandCannedFeature(featureId)
      closeTreeContextMenu()
    },
    editSketch: (featureId: string) => {
      // A generated shape's parameters own its geometry, so the entry states
      // the way out instead of silently doing nothing (#1112 A2).
      if (isCannedFeature(resolveFeatureInstance(project, featureId))) {
        useNoticeStore.getState().showNotice('sketch.canned.actionRefused')
        closeTreeContextMenu()
        return
      }
      // A text run has no editable sketch; its own editor is Edit text (#1325).
      if (resolveFeatureInstance(project, featureId)?.kind === 'text') {
        selectFeature(featureId)
        useTextEditRequestStore.getState().requestTextEdit(featureId)
        closeTreeContextMenu()
        return
      }
      selectFeature(featureId)
      enterSketchEdit(featureId)
      setCenterTab('sketch')
      closeTreeContextMenu()
    },
    editText: (featureId: string) => {
      selectFeature(featureId)
      useTextEditRequestStore.getState().requestTextEdit(featureId)
      closeTreeContextMenu()
    },
    constraint: (featureId: string) => {
      // Constraints live in sketch editing, which a text run never enters (#1325).
      if (resolveFeatureInstance(project, featureId)?.kind === 'text') {
        closeTreeContextMenu()
        return
      }
      if (isCannedFeature(resolveFeatureInstance(project, featureId))) {
        useNoticeStore.getState().showNotice('sketch.canned.actionRefused')
        closeTreeContextMenu()
        return
      }
      selectFeature(featureId)
      enterSketchEdit(featureId)
      beginConstraint(featureId)
      setCenterTab('sketch')
      closeTreeContextMenu()
    },
    copyFeature: (featureId: string) => {
      runSketchAction(() => startCopyFeature(featureId))
    },
    makeUnique: (featureId: string) => {
      storeMakeUnique(featureId)
      closeTreeContextMenu()
    },
    selectLinkedInstances: (featureId: string) => {
      const defId = getDefinitionId(project.features.find((f) => f.id === featureId)!)
      if (defId) {
        const siblingIds = getInstanceIdsForDefinition(project, defId)
        selectFeatures(siblingIds)
      }
      closeTreeContextMenu()
    },
    moveFeature: (featureId: string) => {
      runSketchAction(() => startMoveFeature(featureId))
    },
    resizeFeature: (featureId: string) => {
      runSketchAction(() => startResizeFeature(featureId))
    },
    rotateFeature: (featureId: string) => {
      runSketchAction(() => startRotateFeature(featureId))
    },
    mirrorFeature: (featureId: string) => {
      runSketchAction(() => startMirrorFeature(featureId))
    },
    offsetFeatures: () => {
      runSketchAction(startOffsetSelectedFeatures)
    },
    joinFeatures: () => {
      runSketchAction(startJoinSelectedFeatures)
    },
    cutFeatures: () => {
      runSketchAction(startCutSelectedFeatures)
    },
    useAsStock: (featureId: string) => {
      setStockSourceFeature(featureId)
    },
    deleteFeatures: (featureIds: string[]) => {
      deleteFeatures(featureIds)
      closeTreeContextMenu()
    },
    createQuickOperation: async (featureId: string, quickOp: QuickOperation) => {
      closeTreeContextMenu()
      // Load the bundled library so addOperation can auto-pick/import a proper tool.
      const libraryTools = await loadBundledToolLibrary().then((library) => library.tools).catch(() => [])
      const target = { source: 'features' as const, featureIds: [featureId] }
      const operationId = quickOp.kind === 'flat_bottom_v_carve'
        ? addFlatBottomVCarve(target, libraryTools)
        : addOperation(quickOp.kind, quickOp.pass, target, libraryTools)
      if (!operationId) {
        return
      }
      setRightTab('operations')
      onSelectedOperationIdChange(operationId)
    },
    addToOperation: (featureIds: string[], operationId: string) => {
      const operation = project.operations.find((item) => item.id === operationId)
      const target = operation?.target
      if (!operation || !target || target.source !== 'features') {
        closeTreeContextMenu()
        return
      }
      // updateOperation re-validates the merged target; the menu only offers
      // candidates that pass the same check, so this cannot be a silent no-op.
      const missing = featureIds.filter((featureId) => !target.featureIds.includes(featureId))
      if (missing.length > 0) {
        updateOperation(operationId, {
          target: { source: 'features', featureIds: [...target.featureIds, ...missing] },
        })
      }
      closeTreeContextMenu()
    },
    removeFromOperation: (featureIds: string[], operationId: string) => {
      const operation = project.operations.find((item) => item.id === operationId)
      const target = operation?.target
      if (!operation || !target || target.source !== 'features') {
        closeTreeContextMenu()
        return
      }
      updateOperation(operationId, {
        target: {
          source: 'features',
          featureIds: target.featureIds.filter((featureId) => !featureIds.includes(featureId)),
        },
      })
      closeTreeContextMenu()
    },
    groupFeatures: () => {
      groupSelectedFeaturesIntoNewFolder()
      closeTreeContextMenu()
    },
    assignToFolder: (featureIds: string[], folderId: string) => {
      assignFeaturesToFolder(featureIds, folderId)
      closeTreeContextMenu()
    },
    createNewFolderAndAssign: (featureIds: string[]) => {
      // The new folder must live in the selection's own tree section
      // (features / regions / construction); mixed selections get no folder.
      const section = commonSectionOfIds(project, featureIds)
      if (section !== null) {
        const folderId = addFeatureFolder(section)
        if (folderId) {
          assignFeaturesToFolder(featureIds, folderId)
        }
      }
      closeTreeContextMenu()
    },
    editTab: (tabId: string) => {
      enterTabEdit(tabId)
      setCenterTab('sketch')
      closeTreeContextMenu()
    },
    copyTab: (tabId: string) => {
      runSketchAction(() => startCopyTab(tabId))
    },
    moveTab: (tabId: string) => {
      runSketchAction(() => startMoveTab(tabId))
    },
    deleteTab: (tabId: string) => {
      deleteTab(tabId)
      closeTreeContextMenu()
    },
    deleteTabs: (tabIds: string[]) => {
      deleteTabs(tabIds)
      closeTreeContextMenu()
    },
    editClamp: (clampId: string) => {
      enterClampEdit(clampId)
      setCenterTab('sketch')
      closeTreeContextMenu()
    },
    copyClamp: (clampId: string) => {
      runSketchAction(() => startCopyClamp(clampId))
    },
    moveClamp: (clampId: string) => {
      runSketchAction(() => startMoveClamp(clampId))
    },
    deleteClamp: (clampId: string) => {
      deleteClamp(clampId)
      closeTreeContextMenu()
    },
    deleteClamps: (clampIds: string[]) => {
      deleteClamps(clampIds)
      closeTreeContextMenu()
    },
  }
}

export function useFeatureTreeActions({
  setCenterTab,
  setRightTab,
  closeTreeContextMenu,
  onSelectedOperationIdChange,
}: UseFeatureTreeActionsArgs): FeatureTreeActions {
  const {
    selectFeature,
    selectFeatures,
    enterSketchEdit,
    enterTabEdit,
    enterClampEdit,
    deleteFeatures,
    deleteTab,
    deleteClamp,
    deleteTabs,
    deleteClamps,
    startMoveFeature,
    startCopyFeature,
    startResizeFeature,
    startRotateFeature,
    startMirrorFeature,
    startOffsetSelectedFeatures,
    startJoinSelectedFeatures,
    startCutSelectedFeatures,
    beginConstraint,
    startMoveTab,
    startCopyTab,
    startMoveClamp,
    startCopyClamp,
    setStockSourceFeature,
    addOperation,
    addFlatBottomVCarve,
    updateOperation,
    makeUnique: storeMakeUnique,
    groupSelectedFeaturesIntoNewFolder,
    assignFeaturesToFolder,
    addFeatureFolder,
    expandCannedFeature,
    project,
  } = useProjectStore()

  return useMemo(() => createFeatureTreeActions({
    setCenterTab,
    setRightTab,
    closeTreeContextMenu,
    onSelectedOperationIdChange,
    storeActions: {
      selectFeature,
      selectFeatures,
      enterSketchEdit,
      enterTabEdit,
      enterClampEdit,
      deleteFeatures,
      deleteTab,
      deleteClamp,
      deleteTabs,
      deleteClamps,
      startMoveFeature,
      startCopyFeature,
      startResizeFeature,
      startRotateFeature,
      startMirrorFeature,
      startOffsetSelectedFeatures,
      startJoinSelectedFeatures,
      startCutSelectedFeatures,
      beginConstraint,
      startMoveTab,
      startCopyTab,
      startMoveClamp,
      startCopyClamp,
      setStockSourceFeature,
      addOperation,
      addFlatBottomVCarve,
      updateOperation,
      makeUnique: storeMakeUnique,
      groupSelectedFeaturesIntoNewFolder,
      assignFeaturesToFolder,
      addFeatureFolder,
      expandCannedFeature,
      project,
    },
  }), [
    addFeatureFolder,
    addOperation,
    addFlatBottomVCarve,
    assignFeaturesToFolder,
    beginConstraint,
    closeTreeContextMenu,
    deleteClamp,
    deleteClamps,
    deleteFeatures,
    deleteTab,
    deleteTabs,
    enterClampEdit,
    enterSketchEdit,
    enterTabEdit,
    expandCannedFeature,
    groupSelectedFeaturesIntoNewFolder,
    onSelectedOperationIdChange,
    project,
    selectFeature,
    selectFeatures,
    setCenterTab,
    setRightTab,
    setStockSourceFeature,
    startCopyClamp,
    startCopyFeature,
    startCopyTab,
    startCutSelectedFeatures,
    startJoinSelectedFeatures,
    startMirrorFeature,
    startMoveClamp,
    startMoveFeature,
    startMoveTab,
    startOffsetSelectedFeatures,
    startResizeFeature,
    startRotateFeature,
    storeMakeUnique,
    updateOperation,
  ])
}
