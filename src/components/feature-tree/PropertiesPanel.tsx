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

import { ShapedStockFields } from './ShapedStockFields'
import { PropertiesGroup, PropertiesLayout } from '../common/PropertiesLayout'
import { LayerOrigin, StockLayers, StockThicknessField } from './StockLayers'
import { ModelPlacementButton } from './ModelPlacementButton'
import { memo, useCallback, useContext, useMemo, useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import { ExpandedPanelContext } from '../layout/expandedPanelContext'
import { Select } from '../Select'
import { DisclosureSection } from '../common/DisclosureSection'
import { ZRangeSlider } from './ZRangeSlider'
import { clampDomainMax, validateZEdits } from './mixedValue'
import { BulkTabProperties } from './BulkTabProperties'
import { BulkClampProperties } from './BulkClampProperties'
import { ChuckProperties } from './ChuckProperties'
import { DraftTextInput } from './DraftTextInput'
import { DraftNumberInput } from './DraftNumberInput'
import { getStockBounds, isRoundStock, profileExceedsStock, profileHasSelfIntersection, rectProfile, roundStockDiameter, roundStockLength, tabShape } from '../../types/project'
import type { SketchProfile, StockAxis, TabShape } from '../../types/project'
import { barLength, isBarStock, isSquareStock } from '../../types/barStock'
import { useProjectStore } from '../../store/projectStore'
import { originAfterStockEdit, resizeRoundStock, resizeSquareStock } from '../../store/helpers/stockShape'
import { defaultRoundWorkholding, isRoundWorkholding, roundWorkholdingDiameter } from '../../store/helpers/roundWorkholding'
import {
  projectMachineMismatch,
  projectType,
  stockShapesForProjectType,
} from '../../store/helpers/projectType'
import { machineOptionsForType, projectTypeLabelKey } from './projectTypeChoice'
import { getDefinitionId, getInstanceIdsForDefinition } from '../../store/helpers/featureDefinitions'
import { canChooseSubtract, isMachinable, sectionForOperation } from '../../store/helpers/featureRoles'
import type { FeatureTreeSection } from '../../store/helpers/featureRoles'
import { getFeatureGeometryProfiles } from '../../text'
import { useTextEditRequestStore } from '../../store/textEditRequestStore'
import { textPathRefreshState } from '../../store/helpers/textPathSource'
import {
  cannedShapeDepth,
  cannedShapeEditorFor,
  cannedShapeIsExpandable,
  cannedShapeIsModel,
  cannedShapeLabelKey,
  cannedShapeSummary,
  cannedShapeSurface,
  cannedShapeZIsOwned,
  isCannedFeature,
} from '../../cannedShapes'
import { CannedShapeSummaryLine } from './CannedShapeSummaryLine'
import { rotaryPatternSurfaceOfFeature, rotarySurfaceZ } from '../../store/helpers/rotarySurface'
import { aroundSurfaceStarts } from '../../store/helpers/turnedSheet'
import { aroundSurfaceStartText } from './aroundSurfaceStartText'
import { convertLength, formatLength } from '../../utils/units'
import { MachineDefinitionManagerDialog } from '../machine/MachineDefinitionManagerDialog'
import { getActiveMachineDefinition } from '../../engine/gcode/definitions'
import { machineCandidates, machineSnapshotStatus } from '../../machine/registry'
import { useMachineLibrary } from '../../machine/useMachineLibrary'
import { useRequestUnitConversion } from '../project/UnitConversionContext'
import type { FeatureOperation, RegionMaskMode } from '../../types/project'
import { resolvedProjectFeatures } from '../../store/helpers/resolveFeatures'
import { useI18n } from '../../i18n/i18nContext'
import type { MessageKey } from '../../i18n/locales/en'
import { activeFace, faceAngles, linkedCopiesOffFace, projectUsesBothFaces } from '../../store/helpers/activeFace'
import { AuthoringFaceRow } from './FaceChip'
import { FaceZRange } from './FaceZRange'
import { FindCavitiesSection } from '../modelRecognition/FindCavitiesSection'
import { EditReliefButton } from '../project/EditReliefDialog'
import { rotaryProjectNeedsMm } from '../export/rotaryUnitsNotice'

// Resolved profiles keep their identity across selection and hover updates.
// Recheck when an edit, transform or undo replaces the resolved geometry.
const SelfIntersectionWarning = memo(function SelfIntersectionWarning({ profile }: { profile: SketchProfile }) {
  const { t } = useI18n()
  if (!profileHasSelfIntersection(profile)) return null
  return <div className="properties-warning">{t('featureTree.properties.warning.selfIntersect')}</div>
})

/**
 * Memoised because `App` subscribes to the whole store without a selector and
 * renders `<PropertiesPanel />` inline, so every store write re-renders this
 * panel as a child regardless of its own per-field selectors. The component
 * takes no props, so the comparison is free and can never go stale.
 *
 * Without this the selectors below are inert: a 30-event canvas drag produced
 * 30 panel renders both before and after converting them. With it, 0.
 */
export const PropertiesPanel = memo(function PropertiesPanel({ onEditModelPlacement }: {
  onEditModelPlacement?: (ids: readonly string[], launcher: HTMLButtonElement, orientationId?: string) => void
}) {
  const project = useProjectStore((s) => s.project)
  const selection = useProjectStore((s) => s.selection)
  const addFeatureFolder = useProjectStore((s) => s.addFeatureFolder)
  const startAddTabPlacement = useProjectStore((s) => s.startAddTabPlacement)
  const startAddClampPlacement = useProjectStore((s) => s.startAddClampPlacement)
  const assignFeaturesToFolder = useProjectStore((s) => s.assignFeaturesToFolder)
  const deleteTab = useProjectStore((s) => s.deleteTab)
  const deleteClamp = useProjectStore((s) => s.deleteClamp)
  const deleteFeatureFolder = useProjectStore((s) => s.deleteFeatureFolder)
  const toggleFolderGrouped = useProjectStore((s) => s.toggleFolderGrouped)
  const setProjectName = useProjectStore((s) => s.setProjectName)
  const setShowFeatureInfo = useProjectStore((s) => s.setShowFeatureInfo)
  const setProjectClearances = useProjectStore((s) => s.setProjectClearances)
  const setProjectMachine = useProjectStore((s) => s.setProjectMachine)
  const { library: machineLibrary } = useMachineLibrary()
  const setOrigin = useProjectStore((s) => s.setOrigin)
  const startPlaceOrigin = useProjectStore((s) => s.startPlaceOrigin)
  const loadBackdropImage = useProjectStore((s) => s.loadBackdropImage)
  const backdropImageLoading = useProjectStore((s) => s.backdropImageLoading)
  const setBackdropImageLoading = useProjectStore((s) => s.setBackdropImageLoading)
  const updateBackdrop = useProjectStore((s) => s.updateBackdrop)
  const deleteBackdrop = useProjectStore((s) => s.deleteBackdrop)
  const startMoveBackdrop = useProjectStore((s) => s.startMoveBackdrop)
  const startResizeBackdrop = useProjectStore((s) => s.startResizeBackdrop)
  const startRotateBackdrop = useProjectStore((s) => s.startRotateBackdrop)
  const setGrid = useProjectStore((s) => s.setGrid)
  const setStock = useProjectStore((s) => s.setStock)
  const setStockAndOrigin = useProjectStore((s) => s.setStockAndOrigin)
  const setStockShape = useProjectStore((s) => s.setStockShape)
  const setStockSourceFeature = useProjectStore((s) => s.setStockSourceFeature)
  const updateTab = useProjectStore((s) => s.updateTab)
  const updateClamp = useProjectStore((s) => s.updateClamp)
  const updateFeatureFolder = useProjectStore((s) => s.updateFeatureFolder)
  const updateFeature = useProjectStore((s) => s.updateFeature)
  const updateFeatures = useProjectStore((s) => s.updateFeatures)
  // The face rows appear only once the project uses both faces (issue #945).
  const bothFaces = useProjectStore((s) => projectUsesBothFaces(s.project))
  const workspaceFace = useProjectStore((s) => activeFace(s.project))
  const face = faceAngles(project)
  const deleteFeature = useProjectStore((s) => s.deleteFeature)
  const deleteFeatures = useProjectStore((s) => s.deleteFeatures)
  const beginHistoryTransaction = useProjectStore((s) => s.beginHistoryTransaction)
  const commitHistoryTransaction = useProjectStore((s) => s.commitHistoryTransaction)
  const enterSketchEdit = useProjectStore((s) => s.enterSketchEdit)
  const enterStockSketchEdit = useProjectStore((s) => s.enterStockSketchEdit)
  const enterTabEdit = useProjectStore((s) => s.enterTabEdit)
  const enterClampEdit = useProjectStore((s) => s.enterClampEdit)
  const deleteConstraint = useProjectStore((s) => s.deleteConstraint)
  const makeUnique = useProjectStore((s) => s.makeUnique)
  const expandTextFeature = useProjectStore((s) => s.expandTextFeature)
  const expandCannedFeature = useProjectStore((s) => s.expandCannedFeature)
  const features = useMemo(() => resolvedProjectFeatures(project), [project])
  const { t } = useI18n()
  const backdropFileInputRef = useRef<HTMLInputElement>(null)
  const expandedPanelCtx = useContext(ExpandedPanelContext)
  const requestUnitConversion = useRequestUnitConversion()
  const closeExpanded = useCallback(
    () => expandedPanelCtx?.closeExpandedPanel(),
    [expandedPanelCtx],
  )

  const selectedFeatureIds = selection.selectedFeatureIds
  const selectedFeatureId = selectedFeatureIds.length === 1 ? selectedFeatureIds[0] : null
  const units = project.meta.units
  const minimumLength = convertLength(1, 'mm', units)
  const minimumPanelSpan = convertLength(20, 'mm', units)
  const minimumSnap = convertLength(0.0001, 'mm', units)

  const selectedFeature = selectedFeatureId
    ? features.find((feature) => feature.id === selectedFeatureId) ?? null
    : null
  const selectedNode = selection.selectedNode
  const selectedFolder =
    selectedNode?.type === 'folder'
      ? project.featureFolders.find((folder) => folder.id === selectedNode.folderId) ?? null
      : null
  const selectedClamp =
    selectedNode?.type === 'clamp'
      ? project.clamps.find((clamp) => clamp.id === selectedNode.clampId) ?? null
      : null
  const selectedTab =
    selectedNode?.type === 'tab'
      ? project.tabs.find((tab) => tab.id === selectedNode.tabId) ?? null
      : null
  const allSelectedFeatures = features.filter((feature) => selectedFeatureIds.includes(feature.id))
  const commonSelectedFolderId =
    allSelectedFeatures.length > 0 &&
    allSelectedFeatures.every((feature) => feature.folderId === allSelectedFeatures[0]?.folderId)
      ? allSelectedFeatures[0]?.folderId ?? null
      : '__mixed__'
  // P2-1: all selected features are in a grouped folder — disable the folder dropdown.
  const allSelectedInGroupedFolder =
    allSelectedFeatures.length > 0 &&
    allSelectedFeatures.every((f) => {
      if (!f.folderId) return false
      const folder = project.featureFolders.find((ff) => ff.id === f.folderId)
      return folder?.grouped === true
    })
  const commonSelectedOperation =
    allSelectedFeatures.length > 0 &&
    allSelectedFeatures.every((feature) => feature.operation === allSelectedFeatures[0]?.operation)
      ? allSelectedFeatures[0]?.operation ?? null
      : '__mixed__'
  const selectedRegionFeatures = allSelectedFeatures.filter((feature) => feature.operation === 'region')
  const commonSelectedRegionMaskMode =
    selectedRegionFeatures.length > 0 &&
    selectedRegionFeatures.every(
      (feature) => (feature.regionMaskMode ?? 'include') === (selectedRegionFeatures[0]?.regionMaskMode ?? 'include'),
    )
      ? selectedRegionFeatures[0]?.regionMaskMode ?? 'include'
      : '__mixed__'
  const selectedZEditableFeatures = allSelectedFeatures.filter(
    (feature) => isMachinable(feature) && !cannedShapeZIsOwned(feature.canned),
  )
  const selectedZEditableFeatureIds = selectedZEditableFeatures.map((feature) => feature.id)
  // The rotary canned kinds have no Z control to share: their span comes from
  // the parameter their Edit panel writes, so a multi-selection leaves them out
  // of the shared editor (#1112 rt6-a, item 39). Since rt7-d a Thread's or
  // Flutes' Depth is reported on its own Shape summary, which a multi-selection
  // does not show — but the slot must still stay empty rather than fall through
  // to the "follows stock" line below, because the span does come from the Edit
  // panel (#1112 rt7-b). A Turn and a Polygon report nothing either, so a
  // selection of kinds that all own their span stays empty too.
  const selectedReportsCannedDepth = allSelectedFeatures.some(
    (feature) => cannedShapeDepth(feature.canned) !== null,
  )
  const selectedAllOwnTheirZ = allSelectedFeatures.length > 0
    && allSelectedFeatures.every((feature) => isMachinable(feature) && cannedShapeZIsOwned(feature.canned))
  // Line-operation features (including closed profiles) are treated as
  // open for Z purposes: they are engraved paths with bottom locked at
  // zero, never bottom-editable.
  const selectedClosedEditableFeatures = selectedZEditableFeatures.filter(
    (feature) => feature.sketch.profile.closed && feature.operation !== 'line',
  )
  const selectedOpenEditableFeatures = selectedZEditableFeatures.filter(
    (feature) => !feature.sketch.profile.closed || feature.operation === 'line',
  )
  const hasOpenEditableFeatures = selectedOpenEditableFeatures.length > 0
  const commonSelectedZTop =
    selectedZEditableFeatures.length > 0 &&
    typeof selectedZEditableFeatures[0]?.z_top === 'number' &&
    selectedZEditableFeatures.every((feature) => feature.z_top === selectedZEditableFeatures[0]?.z_top)
      ? selectedZEditableFeatures[0]?.z_top ?? null
      : null
  const commonSelectedZBottom =
    selectedClosedEditableFeatures.length > 0 &&
    typeof selectedClosedEditableFeatures[0]?.z_bottom === 'number' &&
    selectedClosedEditableFeatures.every((feature) => feature.z_bottom === selectedClosedEditableFeatures[0]?.z_bottom)
      ? selectedClosedEditableFeatures[0]?.z_bottom ?? null
      : null
  const selectedNumericZBottoms = selectedClosedEditableFeatures
    .map((feature) => feature.z_bottom)
    .filter((value): value is number => typeof value === 'number')
  const selectedNumericZTops = selectedZEditableFeatures
    .map((feature) => feature.z_top)
    .filter((value): value is number => typeof value === 'number')
  // The project embeds only its own snapshot; the picker lists the current
  // application library, plus the embedded machine when it is not in it.
  const selectedMachine = getActiveMachineDefinition(project)
  const machineStatus = machineSnapshotStatus(selectedMachine, machineLibrary)
  // One candidate list for the machine picker (issue #1028).
  const machineOptionCandidates = machineCandidates(machineLibrary, selectedMachine)
  // The type's own machines come first; the rest keep their place under a
  // heading, so a machine that does not suit the type stays selectable.
  const currentProjectType = projectType(project)
  const machineOptions = machineOptionsForType(
    machineOptionCandidates,
    currentProjectType,
    t('featureTree.properties.machine.none'),
    t('featureTree.properties.machine.groupOther'),
  )
  const machineMismatch = projectMachineMismatch(project)

  function handleBackdropFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    if (!file) {
      return
    }

    if (!file.type.startsWith('image/')) {
      alert(t('featureTree.properties.backdrop.mustBeImage'))
      event.target.value = ''
      return
    }

    setBackdropImageLoading(true)
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : null
      if (!dataUrl) {
        alert(t('featureTree.properties.backdrop.readFailed'))
        setBackdropImageLoading(false)
        event.target.value = ''
        return
      }

      const image = new Image()
      image.onload = () => {
        // The canvas only finishes loading when its image URL changes.
        const sameImage = useProjectStore.getState().project.backdrop?.imageDataUrl === dataUrl
        loadBackdropImage({
          name: file.name.replace(/\.[^.]+$/, '') || 'Backdrop',
          mimeType: file.type || 'image/png',
          imageDataUrl: dataUrl,
          intrinsicWidth: image.naturalWidth || image.width || 1,
          intrinsicHeight: image.naturalHeight || image.height || 1,
        })
        if (sameImage) setBackdropImageLoading(false)
        event.target.value = ''
      }
      image.onerror = () => {
        alert(t('featureTree.properties.backdrop.decodeFailed'))
        setBackdropImageLoading(false)
        event.target.value = ''
      }
      image.src = dataUrl
    }
    reader.onerror = () => {
      alert(t('featureTree.properties.backdrop.readFailed'))
      setBackdropImageLoading(false)
      event.target.value = ''
    }
    reader.readAsDataURL(file)
  }

  const [showManager, setShowManager] = useState(false)
  // "Edit text…" reopens the run in the app shell's one text dialog, which the
  // context menu and a canvas double-click open too (issues #1112 E, #1325).
  const requestTextEdit = useTextEditRequestStore((state) => state.requestTextEdit)

  function renderContent() {

  function renderFolderSelect(value: string | '__mixed__' | null, onChange: (folderId: string | null) => void, disabled?: boolean, section?: FeatureTreeSection) {
    const folders = section
      ? project.featureFolders.filter((folder) => (folder.section ?? 'features') === section)
      : project.featureFolders
    return (
      <Select
        value={value ?? ''}
        options={[
          ...(value === '__mixed__' ? [{ value: '__mixed__', label: t('featureTree.properties.select.mixedFolders') }] : []),
          { value: '', label: t('featureTree.properties.select.root') },
          ...folders.map((folder) => ({ value: folder.id, label: folder.name })),
        ]}
        onChange={(next) => onChange(next === '' || next === '__mixed__' ? null : next)}
        disabled={disabled}
      />
    )
  }

  if (selection.selectedNode?.type === 'project') {
    return (
      <PropertiesLayout data-testid="project-properties">
        <PropertiesGroup key="identity" title={t('featureTree.tree.project')} data-testid="project-identity">
          <label className="properties-field">
            <span>{t('featureTree.properties.name')}</span>
            <DraftTextInput
              key={`project-name-${project.meta.name}`}
              value={project.meta.name}
              onCommit={setProjectName}
            />
          </label>
          <div className="properties-field properties-field--project-type">
            <span>{t('featureTree.properties.projectType')}</span>
            {/* Chosen once, in the New project dialog, and stored (issue #1046). */}
            <strong data-testid="project-type">{t(projectTypeLabelKey(currentProjectType))}</strong>
          </div>
          <label className="properties-field">
            <span>{t('featureTree.properties.units')}</span>
            <Select
              value={project.meta.units}
              options={[
                { value: 'mm', label: t('featureTree.properties.units.mm') },
                { value: 'inch', label: t('featureTree.properties.units.inch') },
              ]}
              onChange={(value) => {
                requestUnitConversion(value)
              }}
            />
          </label>
          <label className="properties-check">
            <input
              type="checkbox"
              checked={project.meta.showFeatureInfo}
              onChange={(event) => setShowFeatureInfo(event.target.checked)}
            />
            {t('featureTree.properties.showFeatureInfo')}
          </label>
        </PropertiesGroup>
        <PropertiesGroup key="machine" data-testid="project-machine">
          <label className="properties-field properties-field--machine">
            <span className="properties-layout-title" role="heading" aria-level={3}>
              {t('featureTree.properties.machine')}
            </span>
            <Select
              value={project.meta.selectedMachineId ?? ''}
              options={machineOptions}
              onChange={(value) => {
                if (!value) {
                  setProjectMachine(null)
                  return
                }
                // Re-picking a machine that is only in the project keeps the
                // embedded snapshot rather than clearing the selection.
                const picked = machineOptionCandidates.find((definition) => definition.id === value)
                  ?? (selectedMachine?.id === value ? selectedMachine : null)
                setProjectMachine(picked)
              }}
            />
          </label>
          {selectedMachine ? (
            <div className="properties-machine-status">
              <span className={selectedMachine.builtin ? 'machine-manager-badge machine-manager-badge--builtin' : 'machine-manager-badge machine-manager-badge--custom'}>
                {selectedMachine.builtin ? t('featureTree.properties.machine.builtin') : t('featureTree.properties.machine.custom')}
              </span>
              <span className="properties-machine-ext">.{selectedMachine.fileExtension}</span>
              {machineStatus.kind === 'update-available' ? (
                <span className="machine-manager-badge machine-manager-badge--update">
                  {t('featureTree.properties.machine.updateAvailable')}
                </span>
              ) : null}
              {machineStatus.kind === 'not-in-library' ? (
                <span className="machine-manager-badge machine-manager-badge--missing">
                  {t('featureTree.properties.machine.notInLibrary')}
                </span>
              ) : null}
              {selectedMachine.builtin ? (
                <span className="properties-machine-hint">{t('featureTree.properties.machine.duplicateHint')}</span>
              ) : null}
            </div>
          ) : null}
          {selectedMachine && rotaryProjectNeedsMm(project, selectedMachine) ? (
            <div className="properties-field-message cam-field-message" role="note" data-testid="machine-rotary-mm-required">
              {t('featureTree.properties.machine.rotaryMmRequired', { machine: selectedMachine.name })}
            </div>
          ) : null}
          {machineMismatch ? (
            <div className="properties-field-message cam-field-message" role="note" data-testid="machine-type-mismatch">
              {t('featureTree.properties.machine.mismatch', { type: t(projectTypeLabelKey(machineMismatch.expected)) })}
            </div>
          ) : null}
          <div className="properties-actions">
            <button type="button" onClick={() => setShowManager(true)}>
              {t('featureTree.properties.machine.manage')}
            </button>
          </div>
        </PropertiesGroup>
        <PropertiesGroup key="clearances" title={t('featureTree.properties.clearances')} startColumn data-testid="project-clearances">
          <label className="properties-field">
            <span>{t('featureTree.properties.safeZ')}</span>
            <DraftNumberInput
              key={`project-max-travel-z-${project.meta.maxTravelZ}`}
              value={project.meta.maxTravelZ}
              units={units}
              min={0}
              onCommit={(next) => setProjectClearances({ maxTravelZ: next })}
            />
          </label>
          <label className="properties-field">
            <span>{t('featureTree.properties.opClearZ')}</span>
            <DraftNumberInput
              key={`project-operation-clearance-z-${project.meta.operationClearanceZ}`}
              value={project.meta.operationClearanceZ}
              units={units}
              min={0}
              onCommit={(next) => setProjectClearances({ operationClearanceZ: next })}
            />
          </label>
          {currentProjectType === 'milling' && (
            <label className="properties-field" data-testid="model-above-stock">
              <span>{t('featureTree.properties.modelAboveStock')}</span>
              <Select<'already_machined' | 'not_cut_yet'>
                value={project.meta.modelAboveStock === 'not_cut_yet' ? 'not_cut_yet' : 'already_machined'}
                options={[
                  {
                    value: 'already_machined',
                    label: t('featureTree.properties.alreadyMachined'),
                    detail: t('featureTree.properties.clearModel'),
                  },
                  {
                    value: 'not_cut_yet',
                    label: t('featureTree.properties.notCutYet'),
                    detail: t('featureTree.properties.clearBlank'),
                  },
                ]}
                onChange={(modelAboveStock) => setProjectClearances({ modelAboveStock })}
              />
            </label>
          )}
          {currentProjectType === 'milling' && (
            <label className="properties-field" data-testid="moves-between-cuts">
              <span>{t('featureTree.properties.movesBetweenCuts')}</span>
              <Select<'stay_down' | 'full_retract'>
                value={project.meta.movesBetweenCuts ?? 'stay_down'}
                options={[
                  {
                    value: 'stay_down',
                    label: t('featureTree.properties.stayDown'),
                    detail: t('featureTree.properties.stayDownDetail'),
                  },
                  {
                    value: 'full_retract',
                    label: t('featureTree.properties.fullRetract'),
                    detail: t('featureTree.properties.fullRetractDetail'),
                  },
                ]}
                onChange={(movesBetweenCuts) => setProjectClearances({ movesBetweenCuts })}
              />
            </label>
          )}
          <label className="properties-field">
            <span>{t("featureTree.properties.clampClearXY")}</span>
            <DraftNumberInput
              key={`project-clamp-clearance-xy-${project.meta.clampClearanceXY}`}
              value={project.meta.clampClearanceXY}
              units={units}
              min={0}
              onCommit={(next) => setProjectClearances({ clampClearanceXY: next })}
            />
          </label>
          <label className="properties-field">
            <span>{t("featureTree.properties.clampClearZ")}</span>
            <DraftNumberInput
              key={`project-clamp-clearance-z-${project.meta.clampClearanceZ}`}
              value={project.meta.clampClearanceZ}
              units={units}
              min={0}
              onCommit={(next) => setProjectClearances({ clampClearanceZ: next })}
            />
          </label>
          <label className="properties-field">
            <span>{t('featureTree.properties.maxSpoilboardCutDepth')}</span>
            {/* The ceiling for every Edge Route's vertical overcut (issue #834). Absent reads as 0. */}
            <DraftNumberInput
              key={`project-max-spoilboard-cut-depth-${project.meta.maxSpoilboardCutDepth ?? 0}`}
              value={project.meta.maxSpoilboardCutDepth ?? 0}
              units={units}
              min={0}
              onCommit={(next) => setProjectClearances({ maxSpoilboardCutDepth: next })}
            />
          </label>
        </PropertiesGroup>
      </PropertiesLayout>
    )
  }

  if (selection.selectedNode?.type === 'grid') {
    return (
      <PropertiesLayout className="properties-layout-compact" data-testid="grid-properties">
        <PropertiesGroup key="grid" title={t('featureTree.tree.grid')}>
          <label className="properties-field">
            <span>{t('featureTree.properties.name')}</span>
            <DraftTextInput value={t('featureTree.properties.name.grid')} disabled />
          </label>
          <label className="properties-field">
            <span>{t("featureTree.properties.gridExtent")}</span>
            <DraftNumberInput
              key={`grid-extent-${project.grid.extent}`}
              value={project.grid.extent}
              units={units}
              min={minimumPanelSpan}
              onCommit={(next) => setGrid({ ...project.grid, extent: next })}
            />
          </label>
          <label className="properties-field">
            <span>{t("featureTree.properties.majorLines")}</span>
            <DraftNumberInput
              key={`grid-major-${project.grid.majorSpacing}-${project.grid.minorSpacing}`}
              value={project.grid.majorSpacing}
              units={units}
              min={minimumLength}
              validate={(next) => next >= project.grid.minorSpacing}
              onCommit={(next) => setGrid({ ...project.grid, majorSpacing: next })}
            />
          </label>
          <label className="properties-field">
            <span>{t("featureTree.properties.minorLines")}</span>
            <DraftNumberInput
              key={`grid-minor-${project.grid.minorSpacing}-${project.grid.majorSpacing}`}
              value={project.grid.minorSpacing}
              units={units}
              min={minimumLength}
              validate={(next) => next <= project.grid.majorSpacing}
              onCommit={(next) => setGrid({ ...project.grid, minorSpacing: next })}
            />
          </label>
          <label className="properties-field">
            <span>{t("featureTree.properties.snapIncrement")}</span>
            <DraftNumberInput
              key={`grid-snap-${project.grid.snapIncrement}-${project.meta.units}`}
              value={project.grid.snapIncrement}
              units={units}
              min={minimumSnap}
              onCommit={(next) => setGrid({ ...project.grid, snapIncrement: next })}
            />
          </label>
          <label className="properties-check">
            <input
              type="checkbox"
              checked={project.grid.visible}
              onChange={(event) => setGrid({ ...project.grid, visible: event.target.checked })}
            />
            <span>{t("featureTree.properties.visible")}</span>
          </label>
        </PropertiesGroup>
      </PropertiesLayout>
    )
  }

  if (selection.selectedNode?.type === 'stock') {
    const sourceFeature = project.stock.sourceFeatureId ? project.stock.sourceFeature : null
    const pair = project.stock.shaped
    const milling = currentProjectType === 'milling'
    const bounds = getStockBounds(project.stock)
    const width = bounds.maxX - bounds.minX
    const height = bounds.maxY - bounds.minY
    const round = isRoundStock(project.stock) ? project.stock : null
    const square = isSquareStock(project.stock) ? project.stock : null
    // The shape control offers only what the project type does (issue #1028):
    // milling and plasma cut a block, rotary turns a bar — round or square
    // (issue #1016 C2-U1). A shape the current stock already has stays listed,
    // so a bar kept from an earlier type can still be converted instead of
    // becoming an unreachable value.
    const offeredShapes = stockShapesForProjectType(currentProjectType)
    const currentShape: 'block' | 'round' | 'square' = round ? 'round' : square ? 'square' : 'block'
    const shapeOptions: ReadonlyArray<'block' | 'round' | 'square'> = offeredShapes.includes(currentShape)
      ? offeredShapes
      : [...offeredShapes, currentShape]
    const shapeLabelKey = (shape: 'block' | 'round' | 'square'): MessageKey => shape === 'block'
      ? (currentProjectType === 'milling' ? 'featureTree.shape.rectangular' : 'featureTree.properties.stock.block')
      : shape === 'round'
        ? 'featureTree.properties.stock.roundBar'
        : 'featureTree.properties.stock.squareBlank'
    const commitRound = (change: { diameter?: number; length?: number; axis?: StockAxis }) => {
      if (!round) return
      const next = resizeRoundStock(round, change)
      setStockAndOrigin(next, originAfterStockEdit(project.origin, project.stock, next))
    }
    // A square blank is resized through its own helper: the side is the physical
    // thickness, the true pivot is side / 2, and a manual origin or a custom
    // workholding diameter is preserved rather than reset (issue #1016 C2-S2).
    const commitSquare = (change: { side?: number; length?: number; axis?: StockAxis }) => {
      if (!square) return
      const next = resizeSquareStock(square, change)
      setStockAndOrigin(next, originAfterStockEdit(project.origin, project.stock, next))
    }

    const thicknessField = <StockThicknessField
      key={`stock-thickness-${width}-${height}-${project.stock.thickness}`}
      project={project} minimum={minimumLength}
      onCommit={next => setStock({ ...project.stock, thickness: next })} />

    const canShape = milling && !round && !square
    return (
      <PropertiesLayout data-testid="stock-properties">
        <PropertiesGroup key="appearance" title={t('featureTree.properties.stock.nameDisabled')}>
          {sourceFeature ? milling && (
            <label className="properties-field">
              <span>{t('featureTree.properties.shape')}</span>
              <DraftTextInput disabled value={t(pair ? 'featureTree.shape.shaped' : 'featureTree.shape.outline')} />
            </label>
          ) : (
            <label className="properties-field">
              <span>{t('featureTree.properties.shape')}</span>
              <div data-testid="stock-shape">
                <Select
                  value={currentShape}
                  options={shapeOptions.map((shape) => ({
                    value: shape,
                    label: t(shapeLabelKey(shape)),
                  }))}
                  onChange={(value) => setStockShape(value)}
                  disabled={shapeOptions.length === 1}
                />
              </div>
            </label>
          )}
          <div className="properties-layout-appearance">
            <label className="properties-field">
              <span>{t('featureTree.properties.color')}</span>
              <input type="color" value={project.stock.color}
                onChange={event => setStock({ ...project.stock, color: event.target.value })} />
            </label>
            <label className="properties-check">
              <input type="checkbox" checked={project.stock.visible}
                onChange={event => setStock({ ...project.stock, visible: event.target.checked })} />
              <span>{t('featureTree.properties.visible')}</span>
            </label>
          </div>
          {sourceFeature && <div className="properties-layout-actions">
            {pair && milling && <span className="properties-hint" data-filter-label>
              {t(project.bands ? 'featureTree.shape.existingLayers' : 'featureTree.shape.singleBlank')}
            </span>}
            <button className="feat-btn" type="button" onClick={() => { setStockSourceFeature(null); closeExpanded() }}>
              {t('featureTree.properties.stock.resetToRect')}
            </button>
          </div>}
        </PropertiesGroup>
        {sourceFeature && !pair && (
          <PropertiesGroup key="outline">
            <div className="properties-layout-source">
              <label className="properties-field">
                <span>{t('featureTree.properties.sourceFeature')}</span>
                <DraftTextInput value={sourceFeature.name} disabled />
              </label>
              <button type="button" className="feat-btn"
                onClick={() => { enterStockSketchEdit(sourceFeature.id); closeExpanded() }}>
                {t('featureTree.properties.stock.editSketch')}
              </button>
            </div>
            {thicknessField}
          </PropertiesGroup>
        )}
        {!sourceFeature && <PropertiesGroup key="dimensions" title={t('featureTree.shape.dimensions')}>
          {round ? (
            <>
              <label className="properties-field">
                <span>{t('featureTree.properties.diameter')}</span>
                <div data-testid="stock-diameter">
                  <DraftNumberInput
                    key={`stock-diameter-${roundStockDiameter(round)}`}
                    value={roundStockDiameter(round)}
                    units={units}
                    min={minimumLength}
                    onCommit={(next) => commitRound({ diameter: next })}
                  />
                </div>
              </label>
              <label className="properties-field">
                <span>{t('featureTree.properties.length')}</span>
                <div data-testid="stock-length">
                  <DraftNumberInput
                    key={`stock-length-${roundStockLength(round)}`}
                    value={roundStockLength(round)}
                    units={units}
                    min={minimumLength}
                    onCommit={(next) => commitRound({ length: next })}
                  />
                </div>
              </label>
              <label className="properties-field">
                <span>{t('featureTree.properties.axis')}</span>
                <div data-testid="stock-axis">
                  <Select
                    value={round.axis}
                    options={[
                      { value: 'x', label: t('featureTree.properties.axis.x') },
                      { value: 'y', label: t('featureTree.properties.axis.y') },
                    ]}
                    onChange={(value) => commitRound({ axis: value })}
                  />
                </div>
              </label>
            </>
          ) : square ? (
            <>
              <label className="properties-field">
                <span>{t('featureTree.properties.side')}</span>
                <div data-testid="stock-side">
                  <DraftNumberInput
                    key={`stock-side-${square.thickness}`}
                    value={square.thickness}
                    units={units}
                    min={minimumLength}
                    onCommit={(next) => commitSquare({ side: next })}
                  />
                </div>
              </label>
              <label className="properties-field">
                <span>{t('featureTree.properties.length')}</span>
                <div data-testid="stock-length">
                  <DraftNumberInput
                    key={`stock-length-${barLength(square)}`}
                    value={barLength(square)}
                    units={units}
                    min={minimumLength}
                    onCommit={(next) => commitSquare({ length: next })}
                  />
                </div>
              </label>
              <label className="properties-field">
                <span>{t('featureTree.properties.axis')}</span>
                <div data-testid="stock-axis">
                  <Select
                    value={square.axis}
                    options={[
                      { value: 'x', label: t('featureTree.properties.axis.x') },
                      { value: 'y', label: t('featureTree.properties.axis.y') },
                    ]}
                    onChange={(value) => commitSquare({ axis: value })}
                  />
                </div>
              </label>
            </>
          ) : (
            <>
              <label className="properties-field">
                <span>{t("featureTree.properties.width")}</span>
                <DraftNumberInput
                  key={`stock-width-${width}-${height}-${project.stock.thickness}`}
                  value={width}
                  units={units}
                  min={minimumPanelSpan}
                  onCommit={(next) => {
                    setStock({ ...project.stock, profile: rectProfile(bounds.minX, bounds.minY, next, height) })
                  }}
                />
              </label>
              <label className="properties-field">
                <span>{t("featureTree.properties.height")}</span>
                <DraftNumberInput
                  key={`stock-height-${width}-${height}-${project.stock.thickness}`}
                  value={height}
                  units={units}
                  min={minimumPanelSpan}
                  onCommit={(next) => {
                    setStock({ ...project.stock, profile: rectProfile(bounds.minX, bounds.minY, width, next) })
                  }}
                />
              </label>
              {thicknessField}
            </>
          )}
        </PropertiesGroup>}
        {canShape && <ShapedStockFields
          key={JSON.stringify([project.stock.sourceFeatureId, pair?.side.id, pair?.axis, pair?.reverse, pair?.offset, pair?.align])}
          close={closeExpanded} />}
        {canShape && !pair && <PropertiesGroup key="layers"><StockLayers /></PropertiesGroup>}
      </PropertiesLayout>
    )
  }

  if (selection.selectedNode?.type === 'origin') {
    const bounds = getStockBounds(project.stock)
    const placePreset = (x: number, y: number, z: number) =>
      setOrigin({ ...project.origin, x, y, z: project.bands ? project.origin.z : z })

    return (
      <PropertiesLayout data-testid="origin-properties">
        <PropertiesGroup key="settings" title={t('featureTree.tree.origin')} data-testid="origin-settings">
          <label className="properties-field">
            <span>{t('featureTree.properties.name')}</span>
            <DraftTextInput
              key={`origin-name-${project.origin.name}`}
              value={project.origin.name}
              onCommit={(next) => setOrigin({ ...project.origin, name: next })}
            />
          </label>
          {project.bands ? <LayerOrigin /> : (
            <label className="properties-field">
              <span>{t("featureTree.properties.z")}</span>
              <DraftNumberInput
                key={`origin-z-${project.origin.z}`}
                value={project.origin.z}
                units={units}
                onCommit={(next) => setOrigin({ ...project.origin, z: next })}
              />
            </label>
          )}
          <label className="properties-check">
            <input
              type="checkbox"
              checked={project.origin.visible}
              onChange={(event) => setOrigin({ ...project.origin, visible: event.target.checked })}
            />
            <span>{t("featureTree.properties.visible")}</span>
          </label>
        </PropertiesGroup>
        <PropertiesGroup key="placement" title={t('featureTree.properties.origin.placement')} startColumn data-testid="origin-placement">
          <div className="properties-actions">
            <button className="feat-btn" type="button" onClick={() => { startPlaceOrigin(); closeExpanded() }}>
              {t('featureTree.properties.origin.placeOrigin')}
            </button>
          </div>
          <div className="properties-group">
            <span className="properties-section-title">{project.bands && 'XY · '}{t('featureTree.properties.origin.presets')}</span>
            <div className="properties-actions">
              <button
                className="feat-btn"
                type="button"
                onClick={() => placePreset(bounds.minX, bounds.minY, project.stock.thickness)}
              >
                {t('featureTree.properties.origin.topLeft')}
              </button>
              <button
                className="feat-btn"
                type="button"
                onClick={() => placePreset((bounds.minX + bounds.maxX) / 2, (bounds.minY + bounds.maxY) / 2, project.stock.thickness)}
              >
                {t('featureTree.properties.origin.centerTop')}
              </button>
              <button
                className="feat-btn"
                type="button"
                onClick={() => placePreset(bounds.minX, bounds.maxY, 0)}
              >
                {t('featureTree.properties.origin.bottomLeft')}
              </button>
            </div>
          </div>
        </PropertiesGroup>
      </PropertiesLayout>
    )
  }

  if (selection.selectedNode?.type === 'backdrop') {
    const backdrop = project.backdrop

    return (
      <PropertiesLayout className={backdrop ? undefined : 'properties-layout-compact'} data-testid="backdrop-properties"
        footer={backdrop && (
          <div className="properties-actions properties-layout-actions">
            <button className="feat-btn feat-btn--delete" type="button" onClick={() => { deleteBackdrop(); closeExpanded() }} disabled={backdropImageLoading}>
              {t('featureTree.properties.backdrop.delete')}
            </button>
          </div>
        )}>
        <PropertiesGroup key="image" title={t('featureTree.tree.backdrop')} data-testid="backdrop-image">
          {backdrop && (
            <label className="properties-field">
              <span>{t('featureTree.properties.name')}</span>
              <DraftTextInput
                key={`backdrop-name-${backdrop.name}`}
                value={backdrop.name}
                onCommit={(next) => updateBackdrop({ name: next || 'Backdrop' })}
              />
            </label>
          )}
          <label className="properties-field">
            <span>{t("featureTree.properties.image")}</span>
            <DraftTextInput
              value={backdrop ? `${backdrop.name} (${backdrop.intrinsicWidth} × ${backdrop.intrinsicHeight})` : t('featureTree.properties.backdrop.noImage')}
              disabled
            />
          </label>
          <div className="properties-actions properties-layout-actions">
            {backdropImageLoading ? (
              <div className="properties-inline-status" role="status" aria-live="polite">
                <span className="inline-spinner" aria-hidden="true" />
                {t('featureTree.properties.backdrop.decoding')}
              </div>
            ) : null}
            <button className="feat-btn" type="button" onClick={() => backdropFileInputRef.current?.click()} disabled={backdropImageLoading}>
              {backdropImageLoading ? t('featureTree.properties.backdrop.loading') : backdrop ? t('featureTree.properties.backdrop.replaceImage') : t('featureTree.properties.backdrop.loadImage')}
            </button>
          </div>
          <input
            ref={backdropFileInputRef}
            type="file"
            accept=".png,.jpg,.jpeg,image/png,image/jpeg"
            style={{ display: 'none' }}
            onChange={handleBackdropFileChange}
          />
          {backdrop && <>
            <label className="properties-check">
              <input
                type="checkbox"
                checked={backdrop.visible}
                onChange={(event) => updateBackdrop({ visible: event.target.checked })}
              />
              <span>{t("featureTree.properties.visible")}</span>
            </label>
            <label className="properties-field">
              <span>{t("featureTree.properties.opacity")}</span>
              <input
                type="range"
                min="5"
                max="100"
                step="1"
                value={Math.round(backdrop.opacity * 100)}
                onChange={(event) => updateBackdrop({ opacity: Number(event.target.value) / 100 })}
              />
            </label>
          </>}
        </PropertiesGroup>
        {backdrop && (
          <PropertiesGroup key="transform" title={t('featureTree.properties.backdrop.sizeAndPosition')} startColumn data-testid="backdrop-transform">
            <label className="properties-field">
              <span>{t("featureTree.properties.width")}</span>
              <DraftNumberInput
                key={`backdrop-width-${backdrop.width}`}
                value={backdrop.width}
                units={units}
                min={minimumLength}
                onCommit={(next) => updateBackdrop({ width: next })}
              />
            </label>
            <label className="properties-field">
              <span>{t("featureTree.properties.height")}</span>
              <DraftNumberInput
                key={`backdrop-height-${backdrop.height}`}
                value={backdrop.height}
                units={units}
                min={minimumLength}
                onCommit={(next) => updateBackdrop({ height: next })}
              />
            </label>
            <label className="properties-field">
              <span>{t("featureTree.properties.angle")}</span>
              <DraftTextInput
                key={`backdrop-angle-${backdrop.orientationAngle}-${workspaceFace}`}
                // Shown as the backdrop points on the face in view; stored in stock space (#945).
                value={String(Math.round(face.direction(backdrop.orientationAngle) * 1000) / 1000)}
                onCommit={(next) => {
                  const parsed = Number(next)
                  if (Number.isFinite(parsed)) {
                    updateBackdrop({ orientationAngle: face.direction(parsed) })
                  }
                }}
              />
            </label>
            <div className="properties-actions">
              <button className="feat-btn" type="button" onClick={() => { startMoveBackdrop(); closeExpanded() }} disabled={backdropImageLoading}>
                {t('featureTree.properties.backdrop.move')}
              </button>
              <button className="feat-btn" type="button" onClick={() => { startResizeBackdrop(); closeExpanded() }} disabled={backdropImageLoading}>
                {t('featureTree.properties.backdrop.resize')}
              </button>
              <button className="feat-btn" type="button" onClick={() => { startRotateBackdrop(); closeExpanded() }} disabled={backdropImageLoading}>
                {t('featureTree.properties.backdrop.rotate')}
              </button>
            </div>
          </PropertiesGroup>
        )}
      </PropertiesLayout>
    )
  }

  if (selection.selectedNode?.type === 'features_root') {
    return (
      <PropertiesLayout className="properties-layout-compact" data-testid="features-root-properties">
        <PropertiesGroup key="features">
          <label className="properties-field">
            <span>{t('featureTree.properties.name')}</span>
            <DraftTextInput value={t('featureTree.properties.name.features')} disabled />
          </label>
          <label className="properties-field">
            <span>{t("featureTree.properties.folders")}</span>
            <DraftTextInput value={`${project.featureFolders.length}`} disabled />
          </label>
          <label className="properties-field">
            <span>{t("featureTree.properties.features")}</span>
            <DraftTextInput value={`${features.length}`} disabled />
          </label>
          <div className="properties-actions">
            <button className="feat-btn" type="button" onClick={() => { addFeatureFolder(); closeExpanded() }}>
              {t('featureTree.properties.actions.addFolder')}
            </button>
          </div>
        </PropertiesGroup>
      </PropertiesLayout>
    )
  }

  if (selection.selectedNode?.type === 'clamps_root') {
    return (
      <PropertiesLayout className="properties-layout-compact" data-testid="clamps-root-properties">
        <PropertiesGroup key="clamps">
          <label className="properties-field">
            <span>{t('featureTree.properties.name')}</span>
            <DraftTextInput value={t('featureTree.properties.name.clamps')} disabled />
          </label>
          <label className="properties-field">
            <span>{t("featureTree.properties.clamps")}</span>
            <DraftTextInput value={`${project.clamps.length}`} disabled />
          </label>
          <div className="properties-actions">
            <button className="feat-btn" type="button" onClick={() => { startAddClampPlacement(); closeExpanded() }}>
              {t('featureTree.properties.actions.addClamp')}
            </button>
          </div>
        </PropertiesGroup>
      </PropertiesLayout>
    )
  }

  if (selection.selectedNode?.type === 'tabs_root') {
    return (
      <PropertiesLayout className="properties-layout-compact" data-testid="tabs-root-properties">
        <PropertiesGroup key="tabs">
          <label className="properties-field">
            <span>{t('featureTree.properties.name')}</span>
            <DraftTextInput value={t('featureTree.properties.name.tabs')} disabled />
          </label>
          <label className="properties-field">
            <span>{t("featureTree.properties.tabs")}</span>
            <DraftTextInput value={`${project.tabs.length}`} disabled />
          </label>
          <div className="properties-actions">
            <button
              className="feat-btn"
              type="button"
              disabled={workspaceFace === 'around'}
              title={workspaceFace === 'around' ? t('featureTree.treeRow.addEntry.tabAround') : undefined}
              onClick={() => { startAddTabPlacement(); closeExpanded() }}
            >
              {t('featureTree.properties.actions.addTab')}
            </button>
          </div>
        </PropertiesGroup>
      </PropertiesLayout>
    )
  }

  if (selectedFolder) {
    const featureCount = features.filter((feature) => feature.folderId === selectedFolder.id).length

    return (
      <PropertiesLayout
        className="properties-layout-compact"
        data-testid="folder-properties"
        footer={(
          <div className="properties-actions properties-layout-actions">
            <button className="feat-btn feat-btn--delete" type="button" onClick={() => { deleteFeatureFolder(selectedFolder.id); closeExpanded() }}>
              {t('featureTree.properties.actions.deleteFolder')}
            </button>
          </div>
        )}
      >
        <PropertiesGroup key="folder">
          <label className="properties-field">
            <span>{t('featureTree.properties.name')}</span>
            <DraftTextInput
              key={`folder-name-${selectedFolder.id}-${selectedFolder.name}`}
              value={selectedFolder.name}
              onCommit={(next) => updateFeatureFolder(selectedFolder.id, { name: next })}
            />
          </label>
          <label className="properties-field">
            <span>{t("featureTree.properties.features")}</span>
            <DraftTextInput value={`${featureCount}`} disabled />
          </label>
          <label className="properties-check">
            <input
              type="checkbox"
              checked={!selectedFolder.collapsed}
              onChange={(event) =>
                updateFeatureFolder(selectedFolder.id, { collapsed: !event.target.checked })
              }
            />
            <span>{t("featureTree.properties.expanded")}</span>
          </label>
          {onEditModelPlacement && (
            <ModelPlacementButton
              project={project}
              ids={project.features.filter((feature) => feature.folderId === selectedFolder.id).map((feature) => feature.id)}
              onOpen={onEditModelPlacement}
            />
          )}
        </PropertiesGroup>
      </PropertiesLayout>
    )
  }

  if (selection.selectedClampIds.length > 1) {
    const selectedClamps = project.clamps.filter((c) => selection.selectedClampIds.includes(c.id))
    return <BulkClampProperties selectedClamps={selectedClamps} units={units} onClose={closeExpanded} />
  }

  if (selectedClamp) {
    // A chuck and a tailstock are round about the bar's axis, so both bar
    // shapes get the same workholding controls (issue #1016 C2 F1): on a
    // square blank the helpers use the true pivot and a diameter that clears
    // the corners, exactly as they do on a round bar.
    const bar = isBarStock(project.stock) ? project.stock : null
    const barWorkholding = bar && isRoundWorkholding(selectedClamp) ? bar : null
    const clampDomain = clampDomainMax(
      [selectedClamp.height],
      convertLength(5, 'mm', units),
      convertLength(5, 'mm', units),
    )
    const clampType: 'clamp' | 'chuck' | 'tailstock' =
      selectedClamp.type === 'chuck'
        ? 'chuck'
        : selectedClamp.type === 'tailstock'
          ? 'tailstock'
          : 'clamp'
    // "Clamp" stands for every plain type; the two round types take their
    // default place and size from the bar they sit on.
    const chooseClampType = (value: 'clamp' | 'chuck' | 'tailstock') => {
      if (value === 'clamp') {
        updateClamp(selectedClamp.id, { type: 'step_clamp' })
        return
      }
      if (bar) {
        updateClamp(selectedClamp.id, defaultRoundWorkholding(value, bar, units))
      }
    }
    return (
      <PropertiesLayout
        className={barWorkholding && selectedClamp.type === 'chuck' ? undefined : 'properties-layout-compact'}
        data-testid="clamp-properties"
        footer={(
          <div className="properties-actions properties-layout-actions">
            <button className="feat-btn" type="button" onClick={() => { enterClampEdit(selectedClamp.id); closeExpanded() }}>
              {t('featureTree.properties.stock.editSketch')}
            </button>
            <button className="feat-btn feat-btn--delete" type="button" onClick={() => { deleteClamp(selectedClamp.id); closeExpanded() }}>
              {t('featureTree.properties.actions.deleteClamp')}
            </button>
          </div>
        )}
      >
        <PropertiesGroup key="identity">
          <label className="properties-field">
            <span>{t('featureTree.properties.name')}</span>
            <DraftTextInput
              key={`clamp-name-${selectedClamp.id}-${selectedClamp.name}`}
              value={selectedClamp.name}
              onCommit={(next) => updateClamp(selectedClamp.id, { name: next })}
            />
          </label>
          {bar ? (
            <label className="properties-field">
              <span>{t('featureTree.properties.clampType')}</span>
              <div data-testid="clamp-type">
                <Select
                  value={clampType}
                  options={[
                    { value: 'clamp', label: t('featureTree.properties.clampType.clamp') },
                    { value: 'chuck', label: t('featureTree.properties.clampType.chuck') },
                    { value: 'tailstock', label: t('featureTree.properties.clampType.tailstock') },
                  ]}
                  onChange={chooseClampType}
                />
              </div>
            </label>
          ) : null}
          <label className="properties-check">
            <input
              type="checkbox"
              checked={selectedClamp.visible}
              onChange={(event) => updateClamp(selectedClamp.id, { visible: event.target.checked })}
            />
            <span>{t("featureTree.properties.visible")}</span>
          </label>
        </PropertiesGroup>
        <PropertiesGroup key="holding" startColumn>
          {barWorkholding && selectedClamp.type === 'chuck' ? (
            <ChuckProperties clamp={selectedClamp} stock={barWorkholding} units={units} onChange={(patch) => updateClamp(selectedClamp.id, patch)} />
          ) : barWorkholding ? (
            <label className="properties-field">
              <span>{t('featureTree.properties.diameter')}</span>
              <div data-testid="clamp-diameter">
                <DraftNumberInput
                  key={`clamp-diameter-${selectedClamp.id}-${roundWorkholdingDiameter(selectedClamp, barWorkholding)}`}
                  value={roundWorkholdingDiameter(selectedClamp, barWorkholding)}
                  units={units}
                  min={minimumLength}
                  // The store derives the height from whatever size is set here.
                  onCommit={(next) => updateClamp(selectedClamp.id, barWorkholding.axis === 'x' ? { h: next } : { w: next })}
                />
              </div>
            </label>
          ) : (
            <ZRangeSlider
              selectionKey={`clamp-${selectedClamp.id}`}
              zTop={selectedClamp.height}
              zBottom={0}
              domainMin={0}
              domainMax={clampDomain}
              units={units}
              bottomLocked
              onCommit={(patch) => {
                if (patch.top !== undefined) { updateClamp(selectedClamp.id, { height: patch.top }) }
                return true
              }}
            />
          )}
        </PropertiesGroup>
      </PropertiesLayout>
    )
  }

  if (selection.selectedTabIds.length > 1) {
    const selectedTabs = project.tabs.filter((t) => selection.selectedTabIds.includes(t.id))
    return <BulkTabProperties selectedTabs={selectedTabs} units={units} stockThickness={project.stock.thickness} onClose={closeExpanded} />
  }

  if (selectedTab) {
    const tabDomainMax = Math.max(selectedTab.z_top, project.stock.thickness, convertLength(5, 'mm', units))
    return (
      <PropertiesLayout
        className="properties-layout-compact"
        data-testid="tab-properties"
        footer={(
          <div className="properties-actions properties-layout-actions">
            <button className="feat-btn" type="button" onClick={() => { enterTabEdit(selectedTab.id); closeExpanded() }}>
              {t('featureTree.properties.stock.editSketch')}
            </button>
            <button className="feat-btn feat-btn--delete" type="button" onClick={() => { deleteTab(selectedTab.id); closeExpanded() }}>
              {t('featureTree.properties.actions.deleteTab')}
            </button>
          </div>
        )}
      >
        <PropertiesGroup key="tab">
          <label className="properties-field">
            <span>{t('featureTree.properties.name')}</span>
            <DraftTextInput
              key={`tab-name-${selectedTab.id}-${selectedTab.name}`}
              value={selectedTab.name}
              onCommit={(next) => updateTab(selectedTab.id, { name: next })}
            />
          </label>
          <ZRangeSlider
            selectionKey={`tab-${selectedTab.id}`}
            zTop={selectedTab.z_top}
            zBottom={selectedTab.z_bottom}
            domainMin={0}
            domainMax={tabDomainMax}
            units={units}
            onCommit={(patch) => {
              if (patch.top !== undefined) updateTab(selectedTab.id, { z_top: patch.top })
              if (patch.bottom !== undefined) updateTab(selectedTab.id, { z_bottom: patch.bottom })
              return true
            }}
          />
          <label className="properties-field">
            <span>{t('featureTree.properties.tabShape')}</span>
            <select
              value={tabShape(selectedTab)}
              onChange={(event) => updateTab(selectedTab.id, { shape: event.target.value as TabShape })}
              data-testid="tab-shape"
            >
              <option value="rect">{t('featureTree.properties.tabShape.rect')}</option>
              <option value="smooth">{t('featureTree.properties.tabShape.smooth')}</option>
            </select>
          </label>
          <span className="properties-hint">{t('featureTree.properties.tabShape.hint')}</span>
          <label className="properties-check">
            <input
              type="checkbox"
              checked={selectedTab.visible}
              onChange={(event) => updateTab(selectedTab.id, { visible: event.target.checked })}
            />
            <span>{t("featureTree.properties.visible")}</span>
          </label>
        </PropertiesGroup>
      </PropertiesLayout>
    )
  }

  if (!selectedFeature) {
    if (selectedFeatureIds.length > 1) {
      return (
        <PropertiesLayout
          data-testid="multi-feature-properties"
          footer={(
            <div className="properties-actions properties-layout-actions">
              <button className="feat-btn" type="button" disabled title={t('featureTree.properties.multi.editSketchDisabled')}>
                {t('featureTree.properties.stock.editSketch')}
              </button>
              <button className="feat-btn feat-btn--delete" type="button" onClick={() => { deleteFeatures(selectedFeatureIds); closeExpanded() }}>
                {t('featureTree.properties.deleteSelected')}
              </button>
            </div>
          )}
        >
          <PropertiesGroup key="selection">
            <label className="properties-field">
              <span>{t("featureTree.properties.selection")}</span>
              <DraftTextInput value={t('featureTree.properties.multi.featuresCount', { count: selectedFeatureIds.length })} disabled />
            </label>
            <label className="properties-field">
              <span>{t("featureTree.properties.editSketch")}</span>
              <DraftTextInput value={t('featureTree.properties.editSketchDisabledMulti')} disabled />
            </label>
            {onEditModelPlacement && <ModelPlacementButton project={project} ids={selectedFeatureIds} onOpen={onEditModelPlacement} />}
          </PropertiesGroup>
          {selection.groupFolderId ? (() => {
            const groupFolder = project.featureFolders.find(f => f.id === selection.groupFolderId)
            if (!groupFolder) return null
            return (
              <PropertiesGroup key="group" title={t('featureTree.properties.multi.group')}>
                <label className="properties-field">
                  <span>{t('featureTree.properties.name')}</span>
                  <DraftTextInput
                    key={`group-name-${groupFolder.id}-${groupFolder.name}`}
                    value={groupFolder.name}
                    onCommit={(next) => updateFeatureFolder(groupFolder.id, { name: next })}
                  />
                </label>
                <div className="properties-actions">
                  <button className="feat-btn" type="button" onClick={() => toggleFolderGrouped(groupFolder.id)}>
                    {t('featureTree.properties.multi.ungroup')}
                  </button>
                  <button className="feat-btn feat-btn--delete" type="button" onClick={() => { deleteFeatureFolder(groupFolder.id); closeExpanded() }}>
                    {t('featureTree.properties.multi.deleteGroup')}
                  </button>
                </div>
              </PropertiesGroup>
            )
          })() : null}
          <PropertiesGroup key="shared" startColumn>
            <label className="properties-field">
              <span>{t("featureTree.properties.folder")}</span>
              {renderFolderSelect(commonSelectedFolderId, (folderId) => {
                assignFeaturesToFolder(selectedFeatureIds, folderId)
              }, allSelectedInGroupedFolder)}
            </label>
            <label className="properties-field">
              <span>{t("featureTree.properties.operation")}</span>
              {allSelectedFeatures.length > 0 && allSelectedFeatures.every((f) => !f.sketch.profile.closed) ? (
                <div className="properties-locked-field" title={t('featureTree.properties.multi.editSketchDisabled')}>
                  <span>{t('featureTree.properties.multi.openProfiles')}</span>
                  <span className="properties-locked-hint" aria-hidden="true">🔒</span>
                </div>
              ) : allSelectedFeatures.some((f) => f.operation === 'model') ? (
                <div className="properties-locked-field" title={t('featureTree.properties.multi.modelLockedTooltip')}>
                  <span>{t('featureTree.properties.multi.containsModel')}</span>
                  <span className="properties-locked-hint" aria-hidden="true">🔒</span>
                </div>
              ) : (
                <Select
                  value={commonSelectedOperation ?? ''}
                  options={[
                    ...(commonSelectedOperation === '__mixed__' ? [{ value: '__mixed__', label: t('featureTree.properties.select.mixedOperations') }] : []),
                    { value: 'subtract', label: t('featureTree.properties.operation.subtract') },
                    { value: 'add', label: t('featureTree.properties.operation.add') },
                    { value: 'line', label: t('featureTree.properties.operation.line') },
                    { value: 'region', label: t('featureTree.properties.operation.region') },
                    { value: 'construction', label: t('featureTree.properties.operation.construction') },
                  ]}
                  onChange={(value) => updateFeatures(selectedFeatureIds, {
                    operation: value as FeatureOperation,
                  })}
                />
              )}
            </label>
            {selectedRegionFeatures.length > 0 && selectedRegionFeatures.length === allSelectedFeatures.length ? (
              <label className="properties-field">
                <span>{t("featureTree.properties.maskMode")}</span>
                <Select
                  value={commonSelectedRegionMaskMode}
                  options={[
                    ...(commonSelectedRegionMaskMode === '__mixed__' ? [{ value: '__mixed__', label: t('featureTree.properties.select.mixedModes') }] : []),
                    { value: 'include', label: t('featureTree.properties.maskMode.include') },
                    { value: 'exclude', label: t('featureTree.properties.maskMode.exclude') },
                  ]}
                  onChange={(value) => {
                    if (value === '__mixed__') return
                    updateFeatures(
                      selectedRegionFeatures.map((feature) => feature.id),
                      { regionMaskMode: value as RegionMaskMode },
                    )
                  }}
                />
              </label>
            ) : null}
            {bothFaces ? <AuthoringFaceRow face={workspaceFace} featureIds={selectedFeatureIds} /> : null}
            {selectedZEditableFeatures.length > 0 && workspaceFace === 'bottom' ? (
              <FaceZRange features={selectedZEditableFeatures} />
            ) : selectedZEditableFeatures.length > 0 ? (
              <ZRangeSlider
                selectionKey={`features-${selectedZEditableFeatureIds.join(',')}`}
                zTop={commonSelectedZTop}
                zBottom={hasOpenEditableFeatures && selectedClosedEditableFeatures.length === 0 ? 0 : commonSelectedZBottom}
                domainMin={0}
                domainMax={Math.max(
                  project.stock.thickness,
                  ...selectedNumericZTops,
                  ...(hasOpenEditableFeatures && selectedClosedEditableFeatures.length === 0 ? [] : selectedNumericZBottoms),
                  convertLength(1, 'mm', units),
                )}
                units={units}
                bottomLocked={hasOpenEditableFeatures && selectedClosedEditableFeatures.length === 0}
                mixedPlaceholder={t('featureTree.properties.select.mixedValues')}
                onCommit={(patch) => {
                  // Per-item effective bottom: closed add/subtract/text/model
                  // features use their real z_bottom; open/Line features always
                  // conceptually sit on the bed (0), never a stale stored non-zero.
                  const getBottom = (f: (typeof selectedZEditableFeatures)[number]) =>
                    (f.sketch.profile.closed && f.operation !== 'line')
                      ? (typeof f.z_bottom === 'number' ? f.z_bottom : 0)
                      : 0

                  // Top or combined patch: validate every Z-editable feature.
                  // Bottom-only patch: validate only closed editable features
                  // (open/Line features are not bottom-edited and must not block
                  // a valid closed-feature bottom edit).
                  const validateItems = patch.top !== undefined
                    ? selectedZEditableFeatures
                    : selectedClosedEditableFeatures

                  if (!validateZEdits(
                    validateItems,
                    (f) => typeof f.z_top === 'number' ? f.z_top : 0,
                    getBottom,
                    patch,
                  )) return false

                  beginHistoryTransaction()
                  if (patch.top !== undefined) {
                    updateFeatures(selectedZEditableFeatureIds, { z_top: patch.top })
                  }
                  if (patch.bottom !== undefined && !(hasOpenEditableFeatures && selectedClosedEditableFeatures.length === 0)) {
                    // Bottom applies only to closed editable features in a mixed selection.
                    const closedIds = selectedClosedEditableFeatures.map((f) => f.id)
                    if (closedIds.length > 0) {
                      updateFeatures(closedIds, { z_bottom: patch.bottom })
                    }
                  }
                  commitHistoryTransaction()
                  return true
                }}
              />
            ) : selectedReportsCannedDepth || selectedAllOwnTheirZ ? (
              // Nothing selected here has a shared Z to edit: either a Thread
              // or Flutes reports a Depth, or every selected feature takes its
              // span from its Edit panel — so the "follows stock" line below
              // would be a wrong answer (#1112 rt6-a, item 39). No line here
              // either: since rt7-d a Thread's or Flutes' Depth is part of its
              // own Shape summary, which a multi-selection does not show, and a
              // Turn and a Polygon report none (#1112 rt7-b).
              null
            ) : (
              <label className="properties-field">
                <span>{t("featureTree.properties.zRange")}</span>
                <div className="properties-locked-field" title={t('featureTree.properties.z.followsStockTooltip')}>
                  <span>{t('featureTree.properties.z.followsStock', { thickness: formatLength(project.stock.thickness, units) })}</span>
                  <span className="properties-locked-hint" aria-hidden="true">🔒</span>
                </div>
              </label>
            )}
          </PropertiesGroup>
        </PropertiesLayout>
      )
    }

    return (
      <div className="panel-empty">
        {t('featureTree.properties.empty')}
      </div>
    )
  }

  const zTop = typeof selectedFeature.z_top === 'number' ? selectedFeature.z_top : 0
  const zBottom = typeof selectedFeature.z_bottom === 'number' ? selectedFeature.z_bottom : 0
  const isTextFeature = selectedFeature.kind === 'text' && !!selectedFeature.text
  const textFeature = isTextFeature ? selectedFeature.text : null
  // A canned shape owns its geometry through parameters; its stored profile is
  // only the placement frame, so the sketch-based readers below must not run on
  // it (issue #1112).
  const isCannedShape = isCannedFeature(selectedFeature)
  const cannedSummary = isCannedShape ? cannedShapeSummary(selectedFeature.canned) : null
  const cannedLabelKey = isCannedShape ? cannedShapeLabelKey(selectedFeature.canned) : null
  // The one "Edit {shape}…" rule Properties and the feature context menu both
  // read, so neither entry point can offer a shape the other refuses — on any
  // face (issue #1112 rt7-c).
  const cannedEditor = cannedShapeEditorFor(selectedFeature)
  const cannedExpandable = isCannedShape && cannedShapeIsExpandable(selectedFeature.canned)
  // The four rotary kinds build their span from a parameter of their own, so
  // the Instance section shows no Z control that could only fight the regenerate
  // (#1112 rt6-a, item 39). The kind is what hides the control, so a parameter
  // set too corrupt to read a number from leaves the slot empty rather than
  // bringing the slider back.
  const cannedZOwned = isCannedShape && cannedShapeZIsOwned(selectedFeature.canned)
  // A generated model's solid is its mesh, rebuilt from its parameters on the
  // bar's pivot, so it gets no 3D orientation section (issue #1112 rt7-e): a
  // rotation about any axis but the bar would tip it off the bar axis, and
  // turning about the bar is the Polygon editor's Rotation field — while a
  // regenerate would undo a manual rotation anyway. The registry is what says a
  // canned kind is a model, so a kind this build does not know still counts as
  // generated rather than falling back to the imported-model controls.
  const isGeneratedModel = isCannedShape || cannedShapeIsModel(selectedFeature.canned)
  // A Thread's or Flutes' Depth is reported on the Shape summary line, and since
  // rt7-d it is measured from a surface there: the resolver the cut itself uses,
  // plus the Z of that surface (#1112 rt6-c). Only this one row's surface is
  // resolved — a multi-selection shows no summary to put it on.
  const cannedDepth = isCannedShape ? cannedShapeDepth(selectedFeature.canned) : null
  const cannedDepthSurface = cannedDepth !== null
    ? rotaryPatternSurfaceOfFeature(project, selectedFeature.id)
    : null
  const cannedDepthSurfaceZ = cannedDepthSurface
    ? rotarySurfaceZ(project.stock, cannedDepthSurface.diameter)
    : null
  // A Turn's diameter and a Polygon's across flats are the height Properties
  // reports, so their summary line names the Z those surfaces reach: the axis
  // plus the radius, from the same helper the Thread span uses (rt6-c).
  // An Around shape whose depth starts above the Turn it sits on (#1131): the
  // note offers the one-click fix that lowers it onto the surface, keeping its
  // depth; across a diameter change there is no one surface, so no fix.
  const surfaceStart = selectedFeature.authoringFace === 'around'
    ? aroundSurfaceStarts(project, [selectedFeature.id]).get(selectedFeature.id) ?? null
    : null
  const cannedSurface = isCannedShape ? cannedShapeSurface(selectedFeature.canned) : null
  const cannedSurfaceZ = cannedSurface ? rotarySurfaceZ(project.stock, cannedSurface.diameter) : null
  const cannedShapesOpen = isCannedShape
    ? getFeatureGeometryProfiles(selectedFeature).some((profile) => !profile.closed)
    : !selectedFeature.sketch.profile.closed
  const exceedsStock = isTextFeature || isCannedShape ? false : profileExceedsStock(selectedFeature.sketch.profile, project.stock)
  const textPathRefresh = isTextFeature ? textPathRefreshState(project, selectedFeature) : null
  const textPathRefreshReason = textPathRefresh?.canRefresh === false ? textPathRefresh.reason : null
  // A run with a vanished source still shows Refresh, disabled with the reason
  // (decision 11: refuse with a reason, never silently do nothing).
  const showTextPathRefresh = textPathRefresh?.canRefresh === true
    || textPathRefreshReason === 'missing-source'
    || textPathRefreshReason === 'empty-source'

  // First SOLID feature in the tree must be 'add' (lines/regions/construction
  // don't count as base solids); imported STL models are locked as Model.
  // Subtract is withheld wherever choosing it would make this row the first
  // solid — the store would turn it straight back into Add (#827) — except in
  // a rotary project, where the bar is already the material (#1054). The other
  // roles stay available.
  const subtractDisabled = selectedFeature.operation !== 'subtract'
    && !canChooseSubtract(features, selectedFeature.id, project)

  const selectedDefId = getDefinitionId(selectedFeature)
  const linkedInstanceCount = getInstanceIdsForDefinition(project, selectedDefId).length
  const hasLinkedInstances = linkedInstanceCount > 1
  // Copies of this shape on the other face change with it (issue #945), and
  // Around participates in no flat face, so it takes the generic "another
  // face" wording whenever either side is Around (issue #395 review).
  const selectedFace = selectedFeature.authoringFace ?? 'top'
  const linkedOnOtherFace = hasLinkedInstances ? linkedCopiesOffFace(project, [selectedFeature.id], selectedFace) : 0
  const linkedOnAround = hasLinkedInstances && project.features.some((feature) => (
    feature.id !== selectedFeature.id
    && getDefinitionId(feature) === selectedDefId
    && (feature.authoringFace ?? 'top') === 'around'
  ))
  const linkedFaceKey = selectedFace === 'around' || linkedOnAround
    ? 'around'
    : selectedFace === 'top' ? 'bottom' : 'top'

  const warnings = (
    <>
      {isTextFeature || isCannedShape ? null : (
        <SelfIntersectionWarning profile={selectedFeature.sketch.profile} />
      )}
      {exceedsStock ? (
        <div className="properties-warning">
          {t('featureTree.properties.warning.exceedsStock')}
        </div>
      ) : null}
      {/* Outside the collapsed sections, like the other warnings: a cut that
          starts in air must be seen without opening anything (#1131). */}
      {surfaceStart ? (
        <div className="properties-warning" data-testid="around-surface-start">
          <p>{aroundSurfaceStartText(t, surfaceStart, project.meta.units)}</p>
          {surfaceStart.kind === 'above' ? (
            <button
              className="feat-btn"
              type="button"
              data-testid="around-surface-start-fix"
              onClick={() => updateFeature(selectedFeature.id, {
                z_top: surfaceStart.zTop,
                z_bottom: surfaceStart.zBottom,
              })}
            >
              {t('featureTree.surfaceStart.fix')}
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  )

  return (
    <PropertiesLayout
      data-testid="feature-properties"
      status={warnings}
      footer={(
        <div className="properties-actions properties-layout-actions">
          {/* Delete is the one action left outside the sections: the edit action
              sits in Shape and Make unique in Instance (issue #1112 rt7-i). */}
          <button className="feat-btn feat-btn--delete" type="button" onClick={() => { deleteFeature(selectedFeature.id); closeExpanded() }}>
            {t('featureTree.properties.deleteFeature')}
          </button>
        </div>
      )}
    >
      <PropertiesGroup key="shape">
        <DisclosureSection
          title={hasLinkedInstances ? t(linkedInstanceCount === 1 ? 'featureTree.properties.shapeShared.one' : 'featureTree.properties.shapeShared.other', { count: linkedInstanceCount }) : t('featureTree.properties.shape')}
          storageKey="feature-shape"
        >
          <label className="properties-field">
            <span>{t("featureTree.properties.operation")}</span>
            {cannedShapesOpen ? (
              // Open profiles convert between Line (engraved path) and
              // Construction (sketch reference) only — mirrors the tree menu.
              // A canned shape's open lines are open by construction (#1112).
              <Select
                value={selectedFeature.operation === 'construction' ? 'construction' : 'line'}
                options={[
                  { value: 'line', label: t('featureTree.properties.operation.line') },
                  { value: 'construction', label: t('featureTree.properties.operation.construction') },
                ]}
                onChange={(value) => updateFeature(selectedFeature.id, {
                  operation: value as import('../../types/project').FeatureOperation,
                })}
              />
            ) : selectedFeature.operation === 'model' ? (
              <div className="properties-locked-field" title={t('featureTree.properties.operation.modelLockedTooltip')}>
                <span>{t('featureTree.properties.operation.model')}</span>
                <span className="properties-locked-hint" aria-hidden="true">🔒</span>
              </div>
            ) : subtractDisabled ? (
              <Select
                value={selectedFeature.operation}
                options={[
                  { value: 'add', label: t('featureTree.properties.operation.add') },
                  { value: 'line', label: t('featureTree.properties.operation.line') },
                  { value: 'region', label: t('featureTree.properties.operation.region') },
                  { value: 'construction', label: t('featureTree.properties.operation.construction') },
                ]}
                onChange={(value) => updateFeature(selectedFeature.id, {
                  operation: value as FeatureOperation,
                })}
              />
            ) : (
              <Select
                value={selectedFeature.operation}
                options={[
                  { value: 'subtract', label: t('featureTree.properties.operation.subtract') },
                  { value: 'add', label: t('featureTree.properties.operation.add') },
                  { value: 'line', label: t('featureTree.properties.operation.line') },
                  { value: 'region', label: t('featureTree.properties.operation.region') },
                  { value: 'construction', label: t('featureTree.properties.operation.construction') },
                ]}
                onChange={(value) => updateFeature(selectedFeature.id, {
                  operation: value as FeatureOperation,
                })}
              />
            )}
          </label>
          {selectedFeature.operation === 'region' ? (
            <label className="properties-field">
              <span>{t("featureTree.properties.maskMode")}</span>
              <Select
                value={selectedFeature.regionMaskMode ?? 'include'}
                options={[
                  { value: 'include', label: t('featureTree.properties.maskMode.include') },
                  { value: 'exclude', label: t('featureTree.properties.maskMode.exclude') },
                ]}
                onChange={(value) => updateFeature(selectedFeature.id, {
                  regionMaskMode: value as RegionMaskMode,
                })}
              />
            </label>
          ) : null}
          {textFeature ? (
            <>
              <p className="properties-note" data-testid="text-summary">
                {/* No height: the run's frame sets its size once placed, so the
                    stored height goes stale after a Resize (issue #1325). */}
                {t('featureTree.properties.text.summary', { text: textFeature.text })}
              </p>
              <div className="properties-actions" style={{ marginTop: '12px' }}>
                <button
                  className="feat-btn"
                  type="button"
                  disabled={selectedFeature.locked}
                  onClick={() => requestTextEdit(selectedFeature.id)}
                >
                  {t('featureTree.properties.text.edit')}
                </button>
                {showTextPathRefresh ? (
                  <button
                    className="feat-btn"
                    type="button"
                    disabled={textPathRefresh?.canRefresh !== true}
                    title={textPathRefresh?.canRefresh !== true
                      ? t('featureTree.properties.text.path.refreshUnavailable')
                      : undefined}
                    onClick={() => {
                      if (!textPathRefresh || !textPathRefresh.canRefresh) return
                      // Re-read the source through the same guide-pick path the
                      // canvas uses, then commit: the baked path stays baked,
                      // and the whole refresh is one undo step.
                      const store = useProjectStore.getState()
                      store.startTextLayout('path')
                      if (!useProjectStore.getState().pendingTextLayout) return
                      useProjectStore.getState().setTextLayoutGuide(textPathRefresh.sourceFeatureId)
                      useProjectStore.getState().completeTextLayout()
                    }}
                  >
                    {t('featureTree.properties.text.path.refresh')}
                  </button>
                ) : null}
              </div>
              {textPathRefreshReason === 'missing-source' || textPathRefreshReason === 'empty-source' ? (
                <p className="properties-note" data-testid="text-path-source-missing">
                  {t('featureTree.properties.text.path.refreshUnavailable')}
                </p>
              ) : null}
            </>
          ) : null}
          {isCannedShape ? (
            <>
              {/* The shape is generated from parameters rather than drawn, so
                  the summary says what it is with a label instead of the
                  drawing tools the reader would otherwise look for. One label
                  per canned shape, every kind (issue #1112 rt7-h). */}
              <span className="properties-canned-label" data-testid="canned-feature-label">
                {t('featureTree.properties.canned.label')}
              </span>
              {cannedSummary ? (
                <CannedShapeSummaryLine
                  summary={cannedSummary}
                  surface={cannedSurface && cannedSurfaceZ !== null
                    ? { surface: cannedSurface, z: cannedSurfaceZ }
                    : null}
                  depth={cannedDepth}
                  depthSurface={cannedDepthSurface && cannedDepthSurfaceZ !== null
                    ? { surface: cannedDepthSurface, z: cannedDepthSurfaceZ }
                    : null}
                  units={units}
                />
              ) : (
                <p className="properties-note" data-testid="canned-shape-unknown">
                  {t('featureTree.properties.canned.unknown')}
                </p>
              )}
              {cannedLabelKey ? (
                <div className="properties-actions" style={{ marginTop: '12px' }}>
                  <button
                    className="feat-btn"
                    type="button"
                    disabled={!cannedEditor}
                    title={cannedEditor ? undefined : t('featureTree.properties.canned.editUnavailable')}
                    onClick={() => { if (cannedEditor) cannedEditor(selectedFeature.id) }}
                  >
                    {t('featureTree.properties.canned.edit', { shape: t(cannedLabelKey as MessageKey) })}
                  </button>
                  {cannedExpandable ? (
                    <button
                      className="feat-btn"
                      type="button"
                      onClick={() => {
                        expandCannedFeature(selectedFeature.id)
                        closeExpanded()
                      }}
                    >
                      {t('featureTree.properties.canned.expand')}
                    </button>
                  ) : null}
                </div>
              ) : null}
              <div className="properties-region-note">
                <span className="properties-region-note__badge">{t('featureTree.properties.canned.noteBadge')}</span>
                <span>{t(cannedExpandable ? 'featureTree.properties.canned.note' : 'featureTree.properties.canned.modelNote')}</span>
              </div>
            </>
          ) : null}
          {isCannedShape || isTextFeature || selectedFeature.kind === 'stl' ? null : (
            // The one edit action Shape offers a drawn feature, in the place a
            // generated shape's "Edit {shape}…" sits. A generated shape has its
            // own editor in the block above, and so does a text run — its
            // "Edit text…" reopens the run, so a sketch edit here would be a
            // second, permanently disabled action (issue #1112 rt7-i). The
            // bottom row is Delete alone now.
            <div className="properties-actions" style={{ marginTop: '12px' }}>
              <button
                className="feat-btn"
                type="button"
                onClick={() => { enterSketchEdit(selectedFeature.id); closeExpanded() }}
              >
                {t('featureTree.properties.stock.editSketch')}
              </button>
            </div>
          )}
          {isTextFeature ? (
            <div className="properties-actions" style={{ marginTop: '12px' }}>
              <button
                className="feat-btn"
                type="button"
                onClick={() => {
                  expandTextFeature(selectedFeature.id)
                  closeExpanded()
                }}
              >
                {t('featureTree.properties.expandText')}
              </button>
            </div>
          ) : null}
          {selectedFeature.operation === 'region' ? (
            <div className="properties-region-note">
              <span className="properties-region-note__badge">{t('featureTree.properties.regionNote.badge')}</span>
              <span>{t('featureTree.properties.regionNote.text')}</span>
            </div>
          ) : null}
          {selectedFeature.operation === 'construction' ? (
            <div className="properties-construction-note">
              <span className="properties-construction-note__badge">{t('featureTree.properties.constructionNote.badge')}</span>
              <span>{t('featureTree.properties.constructionNote.text')}</span>
            </div>
          ) : null}
          {linkedOnOtherFace > 0 ? (
            <p className="properties-note" data-testid="linked-other-face-note">
              {t(
                `featureTree.face.linkedOtherFace.${linkedFaceKey}.${linkedOnOtherFace === 1 ? 'one' : 'other'}`,
                { count: linkedOnOtherFace },
              )}
            </p>
          ) : null}
        </DisclosureSection>
      </PropertiesGroup>
      {!isCannedShape && selectedFeature.sketch.constraints.filter((c) => c.type === 'fixed_distance').length > 0 ? (
        <PropertiesGroup key="constraints" title={t('featureTree.properties.constraints.title')}>
          {selectedFeature.sketch.constraints
            .filter((c) => c.type === 'fixed_distance')
            .map((c) => {
              const refId = c.reference_feature_id ?? c.segment_ids[0]
              const refFeature = refId ? features.find((f) => f.id === refId) : null
              const label = typeof c.value === 'number' ? formatLength(c.value, units) : '—'
              const refName = refFeature?.name ?? (refId ? `#${refId}` : t('featureTree.properties.constraints.world'))
              const isIntersectionConstraint = c.reference_type === 'intersection' || c.reference_snap_mode === 'intersection'
              const typeLabel = isIntersectionConstraint
                ? t('featureTree.properties.constraints.type.intersect')
                : c.reference_type === 'segment'
                  ? t('featureTree.properties.constraints.type.perp')
                  : c.reference_type === 'point_on_segment'
                    ? t('featureTree.properties.constraints.type.line')
                    : c.reference_type === 'midpoint'
                      ? t('featureTree.properties.constraints.type.midpt')
                      : c.reference_index === -1
                        ? t('featureTree.properties.constraints.type.center')
                        : t('featureTree.properties.constraints.type.point')
              const tooltipText = c.is_invalid
                ? (c.error_message ?? t('featureTree.properties.constraints.tooltip.invalid'))
                : isIntersectionConstraint
                  ? t('featureTree.properties.constraints.tooltip.distanceIntersection')
                  : c.reference_type === 'segment'
                    ? t('featureTree.properties.constraints.tooltip.perpendicularSegment')
                    : c.reference_type === 'point_on_segment'
                      ? t('featureTree.properties.constraints.tooltip.pointOnSegment', { percent: Math.round((c.reference_t ?? 0) * 100) })
                      : c.reference_type === 'midpoint'
                        ? t('featureTree.properties.constraints.tooltip.segmentMidpoint')
                        : c.reference_index === -1
                          ? t('featureTree.properties.constraints.tooltip.featureCenter')
                          : t('featureTree.properties.constraints.tooltip.distanceVertex')
              return (
                <div key={c.id} className={`properties-constraint-row${c.is_invalid ? ' properties-constraint-row--invalid' : ''}`}>
                  <span className="properties-constraint-type" title={tooltipText}>{typeLabel}</span>
                  <span className="properties-constraint-label" title={tooltipText}>
                    {c.is_invalid ? '⚠ ' : ''}{label} → {refName}
                  </span>
                  <button
                    type="button"
                    className="tree-action-btn properties-constraint-delete"
                    onClick={() => { deleteConstraint(selectedFeature.id, c.id); closeExpanded() }}
                    title={t('featureTree.properties.constraints.delete')}
                    aria-label={t('featureTree.properties.constraints.delete')}
                  >
                    ×
                  </button>
                </div>
              )
            })}
        </PropertiesGroup>
      ) : null}
      {/* Empty, and so not drawn, for a feature that offers neither. */}
      <PropertiesGroup key="model-actions">
        {onEditModelPlacement && (
          <ModelPlacementButton
            project={project}
            ids={[selectedFeature.id]}
            orientationId={selectedFeature.operation === 'model' && selectedFeature.stl?.meshAssetId && !isGeneratedModel
              ? selectedFeature.id : undefined}
            onOpen={onEditModelPlacement}
          />
        )}
        <EditReliefButton key={selectedFeature.id} featureId={selectedFeature.id} />
        <FindCavitiesSection featureId={selectedFeature.id} />
      </PropertiesGroup>
      <PropertiesGroup key="instance" startColumn>
        <DisclosureSection title={t('featureTree.properties.instance')} storageKey="feature-instance">
          <label className="properties-field">
            <span>{t('featureTree.properties.name')}</span>
            <DraftTextInput
              key={`feature-name-${selectedFeature.id}-${selectedFeature.name}`}
              value={selectedFeature.name}
              onCommit={(next) => updateFeature(selectedFeature.id, { name: next })}
            />
          </label>
          {bothFaces ? <AuthoringFaceRow face={selectedFeature.authoringFace} featureIds={[selectedFeature.id]} /> : null}
          {selectedFeature.operation === 'region' ? (
            <>
              <label className="properties-field">
                <span>{t("featureTree.properties.zRange")}</span>
                <div className="properties-locked-field" title={t('featureTree.properties.z.followsStockTooltip')}>
                  <span>{t('featureTree.properties.z.followsStock', { thickness: formatLength(project.stock.thickness, units) })}</span>
                  <span className="properties-locked-hint" aria-hidden="true">🔒</span>
                </div>
              </label>
            </>
          ) : selectedFeature.operation === 'construction' ? (
            <>
              <label className="properties-field">
                <span>{t("featureTree.properties.zRange")}</span>
                <div className="properties-locked-field" title={t('featureTree.properties.z.notMachinedTooltip')}>
                  <span>{t('featureTree.properties.z.notMachined')}</span>
                  <span className="properties-locked-hint" aria-hidden="true">🔒</span>
                </div>
              </label>
            </>
          ) : selectedFeature.authoringFace === 'bottom' ? (
            <FaceZRange features={[selectedFeature]} />
          ) : cannedZOwned ? (
            // Thread, Flutes, Turn and Polygon: the span is built from the
            // parameter the Edit panel writes, so there is nothing here to edit
            // — and since rt7-d nothing to report either. A Thread's and
            // Flutes' Depth and the surface it is measured from are on the Shape
            // summary line, one section up, with the Edit button right under it;
            // a Turn and a Polygon already name their parameter and its surface
            // Z on that same summary (#1112 rt7-b).
            null
          ) : cannedShapesOpen || selectedFeature.operation === 'line' ? (
            <ZRangeSlider
              selectionKey={`feature-${selectedFeature.id}`}
              zTop={zTop}
              zBottom={0}
              domainMin={0}
              domainMax={Math.max(zTop, project.stock.thickness, convertLength(1, 'mm', units))}
              units={units}
              bottomLocked
              onCommit={(patch) => {
                if (patch.top !== undefined) updateFeature(selectedFeature.id, { z_top: patch.top })
                return true
              }}
            />
          ) : (
            <ZRangeSlider
              selectionKey={`feature-${selectedFeature.id}`}
              zTop={zTop}
              zBottom={zBottom}
              domainMin={0}
              domainMax={Math.max(zTop, zBottom, project.stock.thickness, convertLength(1, 'mm', units))}
              units={units}
              onCommit={(patch) => {
                if (patch.top !== undefined) updateFeature(selectedFeature.id, { z_top: patch.top })
                if (patch.bottom !== undefined) updateFeature(selectedFeature.id, { z_bottom: patch.bottom })
                return true
              }}
            />
          )}
          <label className="properties-field">
            <span>{t("featureTree.properties.folder")}</span>
            {renderFolderSelect(selectedFeature.folderId, (folderId) => {
              assignFeaturesToFolder([selectedFeature.id], folderId)
            }, project.featureFolders.find((f) => f.id === selectedFeature.folderId)?.grouped === true, sectionForOperation(selectedFeature.operation))}
          </label>
          <label className="properties-check">
            <input
              type="checkbox"
              checked={selectedFeature.visible}
              onChange={(event) => updateFeature(selectedFeature.id, { visible: event.target.checked })}
            />
            <span>{t("featureTree.properties.visible")}</span>
          </label>
          <label className="properties-check">
            <input
              type="checkbox"
              checked={selectedFeature.locked}
              onChange={(event) => updateFeature(selectedFeature.id, { locked: event.target.checked })}
            />
            <span>{t("featureTree.properties.locked")}</span>
          </label>
          {/* A shared shape's way out of the link is an instance decision, not a
              property of the geometry, so it lives here rather than in Shape
              (issue #1112 rt7-i). Visibility is unchanged: only while the shape
              is shared. */}
          {hasLinkedInstances ? (
            <div className="properties-actions" style={{ marginTop: '8px' }}>
              <button
                className="feat-btn"
                type="button"
                onClick={() => { makeUnique(selectedFeature.id); closeExpanded() }}
              >
                {t('featureTree.properties.makeUnique')}
              </button>
            </div>
          ) : null}
        </DisclosureSection>
      </PropertiesGroup>
    </PropertiesLayout>
  )
  } // closes renderContent

  return (
    <>
      {renderContent()}
      {showManager && (
        <MachineDefinitionManagerDialog
          onClose={() => setShowManager(false)}
        />
      )}
    </>
  )
})
